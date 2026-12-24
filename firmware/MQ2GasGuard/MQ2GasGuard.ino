#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <esp_system.h>
#include <math.h>
#include <string.h>
#include <strings.h>

// Enter the mobile hotspot credentials used by both the ESP32 and laptop.
const char* WIFI_SSID = "YOUR_MOBILE_HOTSPOT_NAME";
const char* WIFI_PASSWORD = "YOUR_MOBILE_HOTSPOT_PASSWORD";

const char* API_URL =
    "http://10.214.197.1:3000/api/gas/readings";

constexpr uint8_t MQ2_PIN = 34;
constexpr uint8_t BUZZER_PIN = 25;

// Verify your buzzer module before deployment:
// true  = active-HIGH (HIGH turns buzzer ON, matching the existing firmware)
// false = active-LOW  (LOW turns buzzer ON)
constexpr bool BUZZER_ACTIVE_HIGH = true;

// Timing configuration (provisional demo defaults; see hardware notes).
constexpr uint32_t WARMUP_DURATION_MS = 60000;
constexpr uint32_t CALIBRATION_DURATION_MS = 15000;
constexpr uint32_t CALIBRATION_EXTENSION_WINDOW_MS = 10000;
constexpr uint32_t CALIBRATION_RETRY_COOLDOWN_MS = 30000;
constexpr uint8_t MAX_CALIBRATION_EXTENSIONS = 3;

constexpr uint32_t SENSOR_SAMPLE_INTERVAL_MS = 50;
constexpr uint8_t ADC_OVERSAMPLE_COUNT = 8;
constexpr uint32_t REPORT_INTERVAL_MS = 2000;
constexpr uint32_t WIFI_RETRY_MIN_MS = 10000;
constexpr uint32_t WIFI_RETRY_MAX_MS = 60000;
constexpr uint32_t WIFI_HANDSHAKE_TIMEOUT_MS = 15000;
constexpr uint32_t SERIAL_DEBUG_INTERVAL_MS = 1000;

constexpr uint32_t HTTP_CONNECT_TIMEOUT_MS = 1500;
constexpr uint32_t HTTP_RESPONSE_TIMEOUT_MS = 1500;
constexpr uint32_t EVENT_RETRY_INTERVAL_MS = 2000;

// Adaptive baseline and noise-filtering parameters.
// Note: These are relative/statistical parameters tuned against the calibrated
// clean-air baseline — NOT a fixed gas concentration ADC threshold.
// Calibration statistics use EMA-filtered ADC values so noise estimates match
// the filtered signal used by detection.
constexpr float FILTER_EMA_ALPHA = 0.25f;
constexpr float TREND_EMA_ALPHA = 0.04f;
constexpr float MIN_NOISE_FLOOR = 4.0f;
constexpr float MAX_ADAPTED_NOISE = 60.0f;
constexpr float CALIBRATION_MAX_NOISE_STD = 30.0f;
constexpr float CALIBRATION_MAX_SPAN = 120.0f;
constexpr float MAD_TO_STD_FACTOR = 1.253314f;   // sqrt(pi / 2) for normal noise
constexpr float EMA_DIFF_SIGMA_SCALE = 1.772454f; // sqrt(pi / (4 * FILTER_EMA_ALPHA)) for alpha=0.25
constexpr float NOISE_UPDATE_OUTLIER_MULT = 4.0f;

constexpr float TRIGGER_NOISE_MULTIPLIER = 6.0f;
constexpr float TRIGGER_BASELINE_RATIO = 0.07f;
// Lower-bound safety clamp (0.61% of 12-bit ADC range) to protect against
// false alarms when both baseline and measured filtered noise are unusually low.
constexpr float MIN_DELTA_FLOOR = 25.0f;
constexpr float SMALL_TRIGGER_RATIO = 0.60f;
constexpr float RECOVERY_RATIO = 0.50f;

// Slow clean-air baseline drift adaptation (strictly disabled during any
// suspected, confirmed, recovering, or post-recovery cooldown period).
constexpr float BASELINE_ADAPT_ALPHA = 0.002f;
constexpr float NOISE_ADAPT_ALPHA = 0.005f;
constexpr float BASELINE_ADAPT_BAND_RATIO = 0.35f;
constexpr float BASELINE_ADAPT_NOISE_MULT = 2.5f;
constexpr float BASELINE_ADAPT_SLOPE_MAX = 4.0f;

// Confirmation and hysteresis windows.
constexpr uint32_t FAST_CONFIRM_MS = 800;
constexpr uint32_t SMALL_CONFIRM_MS = 3500;
constexpr uint32_t SUSPECTED_CLEAR_MS = 1500;
constexpr uint32_t RECOVERY_CONFIRM_MS = 3500;
constexpr uint32_t BASELINE_REENTRY_COOLDOWN_MS = 15000;

constexpr size_t EVENT_QUEUE_LENGTH = 6;

enum DetectionState : uint8_t {
  STATE_WARMING_UP = 0,
  STATE_CALIBRATING,
  STATE_CALIBRATION_ERROR,
  STATE_NORMAL,
  STATE_SUSPECTED,
  STATE_LEAKAGE_DETECTED,
  STATE_RECOVERING
};

enum EventType : uint8_t {
  EVENT_NONE = 0,
  EVENT_ALERT_START,
  EVENT_RECOVERY
};

struct GasReading {
  uint16_t rawValue;
  float gasValue;             // Filtered ADC value
  bool leakageDetected;
  bool buzzerOn;
  DetectionState detectionState;
  float baseline;
  float delta;
  float deltaPercent;
  float noiseFloor;
  float triggerThreshold;
  float recoveryThreshold;
  bool baselineCalibrated;
  bool baselineLocked;
  bool warmupComplete;
  EventType eventType;
  uint32_t bootId;
  uint32_t eventSeq;
  uint32_t uptimeMs;
  bool hasEventDuration;
  uint32_t eventDurationMs;
};

QueueHandle_t readingQueue = nullptr;
QueueHandle_t eventQueue = nullptr;
SemaphoreHandle_t serialMutex = nullptr;

GasReading currentReading = {
    0, 0.0f, false, false, STATE_WARMING_UP, 0.0f, 0.0f, 0.0f,
    MIN_NOISE_FLOOR, MIN_DELTA_FLOOR, MIN_DELTA_FLOOR * RECOVERY_RATIO,
    false, true, false, EVENT_NONE, 0, 0, 0, false, 0};

DetectionState detectionState = STATE_WARMING_UP;
bool warmupComplete = false;
bool baselineCalibrated = false;
bool baselineLocked = true;
bool filterInitialized = false;

float filteredAdc = 0.0f;
float prevFilteredAdc = 0.0f;
float slowTrendAdc = 0.0f;
float baselineAdc = 0.0f;
float baselineNoise = MIN_NOISE_FLOOR;
float triggerThreshold = MIN_DELTA_FLOOR;
float recoveryThreshold = MIN_DELTA_FLOOR * RECOVERY_RATIO;

// Unique per-boot identifier and monotonic event sequence for idempotency
// and reboot-safe duration tracking.
uint32_t deviceBootId = 0;
uint32_t nextEventSeq = 0;
bool activeAlertTimerValid = false;
uint32_t activeAlertStartMs = 0;

// Welford online statistics for clean-air baseline calibration.
uint32_t calCount = 0;
float calMean = 0.0f;
float calM2 = 0.0f;
float calMin = 4095.0f;
float calMax = 0.0f;
uint32_t calStartMs = 0;
uint32_t calDurationMs = CALIBRATION_DURATION_MS;
uint32_t calRetryAtMs = 0;
uint8_t calExtensions = 0;

// Timing trackers for state machine and reporting.
uint32_t bootTimeMs = 0;
uint32_t lastSensorSampleMs = 0;
uint32_t lastReportScheduleMs = 0;
uint32_t lastSerialDebugMs = 0;
uint32_t fastTriggerStartMs = 0;
uint32_t smallTriggerStartMs = 0;
uint32_t clearConditionStartMs = 0;
uint32_t recoveryConditionStartMs = 0;
uint32_t baselineCooldownUntilMs = 0;
bool fastTimerActive = false;
bool smallTimerActive = false;
bool clearTimerActive = false;
bool recoveryTimerActive = false;
bool baselineCooldownActive = false;

// Serial command buffer for optional manual recalibration ("CAL").
char serialCmdBuf[16];
size_t serialCmdLen = 0;

const char* detectionStateToString(DetectionState state) {
  switch (state) {
    case STATE_WARMING_UP:
      return "WARMING_UP";
    case STATE_CALIBRATING:
      return "CALIBRATING";
    case STATE_CALIBRATION_ERROR:
      return "CALIBRATION_ERROR";
    case STATE_NORMAL:
      return "NORMAL";
    case STATE_SUSPECTED:
      return "SUSPECTED";
    case STATE_LEAKAGE_DETECTED:
      return "LEAKAGE_DETECTED";
    case STATE_RECOVERING:
      return "RECOVERING";
    default:
      return "NORMAL";
  }
}

const char* eventTypeToString(EventType event) {
  switch (event) {
    case EVENT_ALERT_START:
      return "ALERT_START";
    case EVENT_RECOVERY:
      return "RECOVERY";
    case EVENT_NONE:
    default:
      return "NONE";
  }
}

void logLine(const char* message) {
  if (serialMutex == nullptr) {
    Serial.println(message);
    return;
  }

  if (xSemaphoreTake(serialMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
    Serial.println(message);
    xSemaphoreGive(serialMutex);
  }
}

void setBuzzer(bool on) {
  const uint8_t level = (on == BUZZER_ACTIVE_HIGH) ? HIGH : LOW;
  digitalWrite(BUZZER_PIN, level);
}

bool isLeakageState(DetectionState state) {
  return state == STATE_LEAKAGE_DETECTED || state == STATE_RECOVERING;
}

float sanitizeFinite(float value, float fallback = 0.0f) {
  return isfinite(value) ? value : fallback;
}

float clampFloat(float value, float minVal, float maxVal) {
  const float safe = sanitizeFinite(value, minVal);
  if (safe < minVal) return minVal;
  if (safe > maxVal) return maxVal;
  return safe;
}

uint16_t readOversampledAdc() {
  uint32_t sum = 0;
  for (uint8_t i = 0; i < ADC_OVERSAMPLE_COUNT; ++i) {
    sum += static_cast<uint32_t>(analogRead(MQ2_PIN));
  }
  return static_cast<uint16_t>(sum / ADC_OVERSAMPLE_COUNT);
}

void recomputeAdaptiveThresholds() {
  const float effectiveNoise =
      baselineNoise > MIN_NOISE_FLOOR ? baselineNoise : MIN_NOISE_FLOOR;
  const float noiseBased = TRIGGER_NOISE_MULTIPLIER * effectiveNoise;
  const float ratioBased = TRIGGER_BASELINE_RATIO * baselineAdc;

  float candidate = noiseBased > ratioBased ? noiseBased : ratioBased;
  if (candidate < MIN_DELTA_FLOOR) {
    candidate = MIN_DELTA_FLOOR;
  }

  triggerThreshold = sanitizeFinite(candidate, MIN_DELTA_FLOOR);
  recoveryThreshold = sanitizeFinite(triggerThreshold * RECOVERY_RATIO,
                                     MIN_DELTA_FLOOR * RECOVERY_RATIO);
}

void resetConfirmationTimers() {
  fastTimerActive = false;
  smallTimerActive = false;
  clearTimerActive = false;
  recoveryTimerActive = false;
}

void resetCalibrationWindow(uint32_t now, uint32_t durationMs) {
  calCount = 0;
  calMean = 0.0f;
  calM2 = 0.0f;
  calMin = 4095.0f;
  calMax = 0.0f;
  calStartMs = now;
  calDurationMs = durationMs;
}

void startCalibration(uint32_t now, bool resetExtensions = true) {
  detectionState = STATE_CALIBRATING;
  baselineCalibrated = false;
  baselineLocked = true;
  activeAlertTimerValid = false;
  resetCalibrationWindow(now, CALIBRATION_DURATION_MS);
  if (resetExtensions) {
    calExtensions = 0;
  }
  resetConfirmationTimers();
  setBuzzer(false);
  logLine("Starting provisional 15-second clean-air baseline calibration.");
}

void enqueueTransitionEvent(const GasReading& snapshot) {
  if (eventQueue == nullptr) {
    return;
  }

  // Non-blocking send so local sensor monitoring and buzzer control never stall
  // when Wi-Fi or the backend is slow or unavailable.
  if (xQueueSend(eventQueue, &snapshot, 0) != pdTRUE) {
    logLine("Event queue full; local alarm remains active.");
  }
}

void publishCurrentSnapshot(uint16_t rawSample, EventType eventType,
                            uint32_t eventUptimeMs, bool hasDuration,
                            uint32_t eventDurationMs) {
  const float safeBaseline = sanitizeFinite(baselineAdc, 0.0f);
  const float safeFiltered = sanitizeFinite(filteredAdc, static_cast<float>(rawSample));
  const float delta = baselineCalibrated ? (safeFiltered - safeBaseline) : 0.0f;
  const float deltaPercent =
      (baselineCalibrated && safeBaseline > 1.0f)
          ? (delta / safeBaseline) * 100.0f
          : 0.0f;
  const bool alarmOn = isLeakageState(detectionState);

  currentReading.rawValue = rawSample;
  currentReading.gasValue = safeFiltered;
  currentReading.leakageDetected = alarmOn;
  currentReading.buzzerOn = alarmOn;
  currentReading.detectionState = detectionState;
  currentReading.baseline = safeBaseline;
  currentReading.delta = sanitizeFinite(delta, 0.0f);
  currentReading.deltaPercent = sanitizeFinite(deltaPercent, 0.0f);
  currentReading.noiseFloor = sanitizeFinite(baselineNoise, MIN_NOISE_FLOOR);
  currentReading.triggerThreshold = sanitizeFinite(triggerThreshold, MIN_DELTA_FLOOR);
  currentReading.recoveryThreshold =
      sanitizeFinite(recoveryThreshold, MIN_DELTA_FLOOR * RECOVERY_RATIO);
  currentReading.baselineCalibrated = baselineCalibrated;
  currentReading.baselineLocked = baselineLocked;
  currentReading.warmupComplete = warmupComplete;
  currentReading.eventType = eventType;
  currentReading.bootId = deviceBootId;
  currentReading.uptimeMs = eventUptimeMs;
  currentReading.hasEventDuration = hasDuration;
  currentReading.eventDurationMs = eventDurationMs;

  if (eventType != EVENT_NONE) {
    nextEventSeq += 1;
    currentReading.eventSeq = nextEventSeq;
  } else {
    currentReading.eventSeq = 0;
  }

  // Local alarm is driven strictly from the local state machine, independent of Wi-Fi.
  setBuzzer(alarmOn);

  if (eventType != EVENT_NONE) {
    enqueueTransitionEvent(currentReading);
  }
}

void updateCalibrationSample(float filteredSample, uint32_t now) {
  const float sample = clampFloat(filteredSample, 0.0f, 4095.0f);
  calCount += 1;
  const float diff = sample - calMean;
  calMean += diff / static_cast<float>(calCount);
  const float diff2 = sample - calMean;
  calM2 += diff * diff2;

  if (sample < calMin) calMin = sample;
  if (sample > calMax) calMax = sample;

  // Keep preview baseline updated while calibrating for dashboard diagnostics.
  baselineAdc = calMean;
  baselineLocked = true;

  if (now - calStartMs < calDurationMs) {
    return;
  }

  const float variance =
      (calCount > 1) ? (calM2 / static_cast<float>(calCount - 1)) : 0.0f;
  const float stdDev = sqrtf(variance > 0.0f ? variance : 0.0f);
  const float span = calMax - calMin;

  const bool unstable =
      (stdDev > CALIBRATION_MAX_NOISE_STD) || (span > CALIBRATION_MAX_SPAN);

  if (unstable) {
    if (calExtensions < MAX_CALIBRATION_EXTENSIONS) {
      calExtensions += 1;
      // Start a FRESH measurement window so an early transient spike does not
      // permanently contaminate calMin/calMax/stdDev across retries.
      resetCalibrationWindow(now, CALIBRATION_EXTENSION_WINDOW_MS);
      char msg[176];
      snprintf(msg, sizeof(msg),
               "Calibration unstable (filtStd=%.1f, span=%.1f); starting fresh retry window (%u/%u).",
               stdDev, span, static_cast<unsigned int>(calExtensions),
               static_cast<unsigned int>(MAX_CALIBRATION_EXTENSIONS));
      logLine(msg);
      return;
    }

    // Never arm detection using an unstable baseline. Enter unarmed fault state
    // and schedule an automatic clean-air recalibration retry after cooldown.
    detectionState = STATE_CALIBRATION_ERROR;
    baselineCalibrated = false;
    baselineLocked = true;
    calRetryAtMs = now + CALIBRATION_RETRY_COOLDOWN_MS;
    resetConfirmationTimers();
    setBuzzer(false);

    char msg[192];
    snprintf(msg, sizeof(msg),
             "CALIBRATION_ERROR: air/sensor remained unstable (filtStd=%.1f, span=%.1f). "
             "Alarm UNARMED; retrying automatically in %us (or send CAL).",
             stdDev, span,
             static_cast<unsigned int>(CALIBRATION_RETRY_COOLDOWN_MS / 1000));
    logLine(msg);
    return;
  }

  baselineAdc = calMean;
  baselineNoise = stdDev > MIN_NOISE_FLOOR ? stdDev : MIN_NOISE_FLOOR;
  if (baselineNoise > MAX_ADAPTED_NOISE) {
    baselineNoise = MAX_ADAPTED_NOISE;
  }
  slowTrendAdc = filteredAdc;
  baselineCalibrated = true;
  recomputeAdaptiveThresholds();

  detectionState = STATE_NORMAL;
  baselineLocked = true;
  baselineCooldownActive = true;
  baselineCooldownUntilMs = now + 3000;
  resetConfirmationTimers();

  char msg[192];
  snprintf(msg, sizeof(msg),
           "Provisional calibration complete: filtBaseline=%.1f | filtStd=%.1f | "
           "span=%.1f | trigger=+%.1f | recovery=+%.1f",
           baselineAdc, baselineNoise, span, triggerThreshold, recoveryThreshold);
  logLine(msg);
}

void updateAdaptiveMonitoring(uint32_t now) {
  const float delta = filteredAdc - baselineAdc;
  const float smallTrigger = triggerThreshold * SMALL_TRIGGER_RATIO;
  const float absDelta = fabsf(delta);
  const float slope = fabsf(filteredAdc - slowTrendAdc);

  switch (detectionState) {
    case STATE_NORMAL: {
      if (delta >= smallTrigger) {
        detectionState = STATE_SUSPECTED;
        baselineLocked = true;
        fastTimerActive = (delta >= triggerThreshold);
        fastTriggerStartMs = now;
        smallTimerActive = true;
        smallTriggerStartMs = now;
        clearTimerActive = false;
        logLine("SUSPECTED: gas response above adaptive small-change band; baseline locked.");
        break;
      }

      if (baselineCooldownActive &&
          static_cast<int32_t>(now - baselineCooldownUntilMs) >= 0) {
        baselineCooldownActive = false;
      }

      const float noiseBand = baselineNoise * BASELINE_ADAPT_NOISE_MULT;
      const float ratioBand = triggerThreshold * BASELINE_ADAPT_BAND_RATIO;
      const float adaptBand = noiseBand < ratioBand ? noiseBand : ratioBand;

      // Update noise estimate from first differences (untruncated full clean-air
      // distribution) so it does not bias downward from quiet-band clipping.
      // For EMA alpha=0.25, sigma_y ~= sqrt(pi / (4*alpha)) * |y_t - y_{t-1}|.
      const bool canAdaptNoise =
          !baselineCooldownActive &&
          (delta < smallTrigger) &&
          (slope <= BASELINE_ADAPT_SLOPE_MAX);

      if (canAdaptNoise) {
        const float rawDiffSigma =
            fabsf(filteredAdc - prevFilteredAdc) * EMA_DIFF_SIGMA_SCALE;
        const float sigmaCap =
            baselineNoise * NOISE_UPDATE_OUTLIER_MULT > MAX_ADAPTED_NOISE
                ? MAX_ADAPTED_NOISE
                : baselineNoise * NOISE_UPDATE_OUTLIER_MULT;
        const float boundedSigma =
            rawDiffSigma < sigmaCap ? rawDiffSigma : sigmaCap;
        float nextNoise =
            baselineNoise + NOISE_ADAPT_ALPHA * (boundedSigma - baselineNoise);
        if (nextNoise < MIN_NOISE_FLOOR) nextNoise = MIN_NOISE_FLOOR;
        if (nextNoise > MAX_ADAPTED_NOISE) nextNoise = MAX_ADAPTED_NOISE;
        baselineNoise = nextNoise;
      }

      // Adapt baseline mean ONLY inside the quiet band with no trend.
      const bool canAdaptBaseline =
          canAdaptNoise && (absDelta <= adaptBand);

      baselineLocked = !canAdaptBaseline;
      if (canAdaptBaseline) {
        baselineAdc += BASELINE_ADAPT_ALPHA * (filteredAdc - baselineAdc);
      }
      if (canAdaptNoise) {
        recomputeAdaptiveThresholds();
      }
      break;
    }

    case STATE_SUSPECTED: {
      // Never allow baseline adaptation while leakage is suspected.
      baselineLocked = true;

      if (delta >= triggerThreshold) {
        clearTimerActive = false;
        if (!fastTimerActive) {
          fastTimerActive = true;
          fastTriggerStartMs = now;
        }
        if (!smallTimerActive) {
          smallTimerActive = true;
          smallTriggerStartMs = now;
        }
        if (now - fastTriggerStartMs >= FAST_CONFIRM_MS ||
            now - smallTriggerStartMs >= SMALL_CONFIRM_MS) {
          detectionState = STATE_LEAKAGE_DETECTED;
          resetConfirmationTimers();
          logLine("ALARM: confirmed gas response above dynamic threshold; buzzer ON.");
        }
      } else if (delta >= smallTrigger) {
        fastTimerActive = false;
        clearTimerActive = false;
        if (!smallTimerActive) {
          smallTimerActive = true;
          smallTriggerStartMs = now;
        }
        if (now - smallTriggerStartMs >= SMALL_CONFIRM_MS) {
          detectionState = STATE_LEAKAGE_DETECTED;
          resetConfirmationTimers();
          logLine("ALARM: confirmed small sustained gas response; buzzer ON.");
        }
      } else if (delta < recoveryThreshold) {
        fastTimerActive = false;
        smallTimerActive = false;
        if (!clearTimerActive) {
          clearTimerActive = true;
          clearConditionStartMs = now;
        } else if (now - clearConditionStartMs >= SUSPECTED_CLEAR_MS) {
          detectionState = STATE_NORMAL;
          baselineLocked = true;
          baselineCooldownActive = true;
          baselineCooldownUntilMs = now + 5000;
          resetConfirmationTimers();
          logLine("Suspected response cleared before confirmation; returning to NORMAL.");
        }
      } else {
        // Inside hysteresis band between recoveryThreshold and smallTrigger.
        // Reset confirmation timers so intermittent fluctuations never accumulate
        // toward an alert, while keeping baselineLocked = true.
        fastTimerActive = false;
        smallTimerActive = false;
        clearTimerActive = false;
      }
      break;
    }

    case STATE_LEAKAGE_DETECTED: {
      baselineLocked = true;
      if (delta < recoveryThreshold) {
        detectionState = STATE_RECOVERING;
        recoveryTimerActive = true;
        recoveryConditionStartMs = now;
        logLine("Gas response dropped below recovery threshold; confirming recovery.");
      }
      break;
    }

    case STATE_RECOVERING: {
      baselineLocked = true;
      if (delta >= recoveryThreshold) {
        detectionState = STATE_LEAKAGE_DETECTED;
        recoveryTimerActive = false;
        logLine("Gas response rose again during recovery; alarm remains active.");
      } else if (recoveryTimerActive &&
                 now - recoveryConditionStartMs >= RECOVERY_CONFIRM_MS) {
        detectionState = STATE_NORMAL;
        baselineLocked = true;
        baselineCooldownActive = true;
        baselineCooldownUntilMs = now + BASELINE_REENTRY_COOLDOWN_MS;
        resetConfirmationTimers();
        logLine("Gas response recovered to normal baseline; buzzer OFF.");
      }
      break;
    }

    case STATE_WARMING_UP:
    case STATE_CALIBRATING:
    case STATE_CALIBRATION_ERROR:
    default:
      baselineLocked = true;
      break;
  }
}

void updateSensorAndAlarm(uint32_t now) {
  if (now - lastSensorSampleMs < SENSOR_SAMPLE_INTERVAL_MS) {
    return;
  }
  lastSensorSampleMs = now;

  const uint16_t rawSample = readOversampledAdc();
  if (!filterInitialized) {
    filteredAdc = static_cast<float>(rawSample);
    prevFilteredAdc = filteredAdc;
    slowTrendAdc = filteredAdc;
    filterInitialized = true;
  } else {
    prevFilteredAdc = filteredAdc;
    filteredAdc += FILTER_EMA_ALPHA * (static_cast<float>(rawSample) - filteredAdc);
    slowTrendAdc += TREND_EMA_ALPHA * (filteredAdc - slowTrendAdc);
  }

  const DetectionState previousState = detectionState;

  if (detectionState == STATE_WARMING_UP) {
    baselineLocked = true;
    setBuzzer(false);

    if (now - bootTimeMs >= WARMUP_DURATION_MS) {
      warmupComplete = true;
      logLine("60-second provisional warm-up complete.");
      startCalibration(now);
    }
  } else if (detectionState == STATE_CALIBRATING) {
    updateCalibrationSample(filteredAdc, now);
  } else if (detectionState == STATE_CALIBRATION_ERROR) {
    baselineLocked = true;
    setBuzzer(false);
    if (static_cast<int32_t>(now - calRetryAtMs) >= 0) {
      logLine("Retrying clean-air baseline calibration after cooldown.");
      startCalibration(now);
    }
  } else {
    updateAdaptiveMonitoring(now);
  }

  EventType eventType = EVENT_NONE;
  bool hasEventDuration = false;
  uint32_t eventDurationMs = 0;

  if (!isLeakageState(previousState) && detectionState == STATE_LEAKAGE_DETECTED) {
    eventType = EVENT_ALERT_START;
    activeAlertTimerValid = true;
    activeAlertStartMs = now;
  } else if (isLeakageState(previousState) && detectionState == STATE_NORMAL) {
    eventType = EVENT_RECOVERY;
    if (activeAlertTimerValid) {
      // Unsigned subtraction handles the 49.7-day millis() rollover safely.
      eventDurationMs = now - activeAlertStartMs;
      hasEventDuration = true;
      activeAlertTimerValid = false;
    }
  }

  publishCurrentSnapshot(rawSample, eventType, now, hasEventDuration,
                         eventDurationMs);

  // Trigger an immediate periodic refresh right after state transitions so the
  // dashboard reflects live status changes without waiting up to 2 seconds.
  if (detectionState != previousState) {
    lastReportScheduleMs = now - REPORT_INTERVAL_MS;
  }
}

void enqueueLatestReading(uint32_t now) {
  // Upload every 2 seconds including WARMING_UP and CALIBRATING stages so the
  // dashboard shows live progress immediately after boot.
  if (now - lastReportScheduleMs < REPORT_INTERVAL_MS) {
    return;
  }
  lastReportScheduleMs = now;

  if (readingQueue != nullptr) {
    // Keep only the newest routine telemetry sample when offline or delayed.
    GasReading snapshot = currentReading;
    snapshot.eventType = EVENT_NONE;
    snapshot.eventSeq = 0;
    snapshot.hasEventDuration = false;
    snapshot.eventDurationMs = 0;
    xQueueOverwrite(readingQueue, &snapshot);
  }
}

void handleSerialCommands(uint32_t now) {
  while (Serial.available() > 0) {
    const char ch = static_cast<char>(Serial.read());
    if (ch == '\r' || ch == '\n') {
      if (serialCmdLen == 0) {
        continue;
      }
      serialCmdBuf[serialCmdLen] = '\0';
      if (strcasecmp(serialCmdBuf, "CAL") == 0) {
        if (!warmupComplete) {
          logLine("Cannot recalibrate while warm-up is still in progress.");
        } else if (detectionState != STATE_NORMAL &&
                   detectionState != STATE_CALIBRATION_ERROR) {
          logLine("Manual recalibration is only allowed in NORMAL or CALIBRATION_ERROR state.");
        } else {
          startCalibration(now);
        }
      }
      serialCmdLen = 0;
    } else if (serialCmdLen < sizeof(serialCmdBuf) - 1) {
      serialCmdBuf[serialCmdLen++] = ch;
    }
  }
}

void printSensorDebug(uint32_t now) {
  if (now - lastSerialDebugMs < SERIAL_DEBUG_INTERVAL_MS) {
    return;
  }
  lastSerialDebugMs = now;

  char line[224];
  snprintf(
      line, sizeof(line),
      "MQ-2 raw=%u | filt=%.1f | base=%.1f%s | delta=%+.1f (%.1f%%) | "
      "trig=+%.1f rec=+%.1f | noise=%.1f | state=%s | buzzer=%s",
      static_cast<unsigned int>(currentReading.rawValue),
      currentReading.gasValue,
      currentReading.baseline,
      currentReading.baselineLocked ? "[LOCK]" : "[ADAPT]",
      currentReading.delta,
      currentReading.deltaPercent,
      currentReading.triggerThreshold,
      currentReading.recoveryThreshold,
      currentReading.noiseFloor,
      detectionStateToString(currentReading.detectionState),
      currentReading.buzzerOn ? "ON" : "OFF");
  logLine(line);
}

bool isRetryableHttpFailure(int responseCode) {
  // Network/timeout errors (< 0), request timeout (408), rate limit (429),
  // and server errors (5xx) should be retried for transition events.
  return responseCode < 0 || responseCode == 408 || responseCode == 429 ||
         responseCode >= 500;
}

// Returns true if the reading was accepted (HTTP 2xx) OR rejected permanently
// (e.g., 4xx validation error that should not retry forever).
// Returns false on transient failure so transition events are kept and retried.
bool postReading(const GasReading& reading) {
  WiFiClient client;
  HTTPClient http;

  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_RESPONSE_TIMEOUT_MS);
  http.setReuse(false);

  if (!http.begin(client, API_URL)) {
    logLine("HTTP setup failed; gas monitoring continues.");
    return false;
  }

  char payload[640];
  const char* status =
      reading.leakageDetected ? "LEAKAGE DETECTED" : "NORMAL";
  const char* buzzer = reading.buzzerOn ? "true" : "false";

  const float safeGasValue = clampFloat(reading.gasValue, 0.0f, 4095.0f);
  const unsigned int safeRawValue =
      reading.rawValue > 4095 ? 4095U : static_cast<unsigned int>(reading.rawValue);
  const float safeBaseline = clampFloat(reading.baseline, 0.0f, 4095.0f);
  const float safeDelta = clampFloat(reading.delta, -4095.0f, 4095.0f);
  const float safeDeltaPercent = sanitizeFinite(reading.deltaPercent, 0.0f);
  const float safeNoiseFloor = clampFloat(reading.noiseFloor, 0.0f, 4095.0f);
  const float safeTrigger = clampFloat(reading.triggerThreshold, 0.0f, 4095.0f);
  const float safeRecovery = clampFloat(reading.recoveryThreshold, 0.0f, 4095.0f);

  char durationField[40] = "";
  if (reading.hasEventDuration) {
    snprintf(durationField, sizeof(durationField), ",\"eventDurationMs\":%lu",
             static_cast<unsigned long>(reading.eventDurationMs));
  }

  char seqField[32] = "";
  if (reading.eventType != EVENT_NONE && reading.eventSeq > 0) {
    snprintf(seqField, sizeof(seqField), ",\"eventSeq\":%lu",
             static_cast<unsigned long>(reading.eventSeq));
  }

  const int written = snprintf(
      payload, sizeof(payload),
      "{\"sensor\":\"MQ-2\",\"gasValue\":%.1f,\"rawValue\":%u,"
      "\"gasStatus\":\"%s\",\"detectionState\":\"%s\",\"buzzerStatus\":%s,"
      "\"baseline\":%.1f,\"delta\":%.1f,\"deltaPercent\":%.1f,"
      "\"noiseFloor\":%.1f,\"triggerThreshold\":%.1f,"
      "\"recoveryThreshold\":%.1f,\"baselineCalibrated\":%s,"
      "\"baselineLocked\":%s,\"warmupComplete\":%s,\"eventType\":\"%s\","
      "\"bootId\":%lu,\"uptimeMs\":%lu%s%s}",
      safeGasValue,
      safeRawValue,
      status,
      detectionStateToString(reading.detectionState),
      buzzer,
      safeBaseline,
      safeDelta,
      safeDeltaPercent,
      safeNoiseFloor,
      safeTrigger,
      safeRecovery,
      reading.baselineCalibrated ? "true" : "false",
      reading.baselineLocked ? "true" : "false",
      reading.warmupComplete ? "true" : "false",
      eventTypeToString(reading.eventType),
      static_cast<unsigned long>(reading.bootId),
      static_cast<unsigned long>(reading.uptimeMs),
      seqField,
      durationField);

  if (written <= 0 || static_cast<size_t>(written) >= sizeof(payload)) {
    logLine("Payload buffer overflow prevented; upload skipped.");
    http.end();
    return true;
  }

  http.addHeader("Content-Type", "application/json");
  const int responseCode = http.POST(String(payload));

  char logBuffer[144];
  if (responseCode >= 200 && responseCode < 300) {
    snprintf(logBuffer, sizeof(logBuffer),
             "Reading uploaded (%s, event=%s); HTTP %d.",
             detectionStateToString(reading.detectionState),
             eventTypeToString(reading.eventType), responseCode);
    logLine(logBuffer);
    http.end();
    return true;
  }

  if (responseCode > 0) {
    snprintf(logBuffer, sizeof(logBuffer),
             "Backend returned HTTP %d (%s); gas monitoring continues.",
             responseCode, eventTypeToString(reading.eventType));
  } else {
    snprintf(logBuffer, sizeof(logBuffer),
             "Upload failed (%d, event=%s); gas monitoring continues.",
             responseCode, eventTypeToString(reading.eventType));
  }
  logLine(logBuffer);
  http.end();
  return !isRetryableHttpFailure(responseCode);
}

void networkTask(void* parameter) {
  (void)parameter;
  uint32_t lastWiFiAttemptMs = millis();
  uint32_t wifiRetryDelayMs = WIFI_RETRY_MIN_MS;
  bool wifiHandshakeActive = true; // Initial WiFi.begin() was called in setup().

  // Hold a dequeued transition event until the backend acknowledges it (or
  // returns a permanent 4xx), so temporary Wi-Fi drops or backend restarts
  // cannot silently lose ALERT_START or RECOVERY events.
  bool hasPendingEvent = false;
  GasReading pendingEvent;
  uint32_t nextEventRetryMs = 0;

  for (;;) {
    const wl_status_t wifiStatus = WiFi.status();
    if (wifiStatus != WL_CONNECTED) {
      const uint32_t now = millis();
      const uint32_t elapsed = now - lastWiFiAttemptMs;

      // Do not interrupt an ongoing association or DHCP handshake.
      const bool terminalFailure =
          wifiStatus == WL_CONNECT_FAILED ||
          wifiStatus == WL_NO_SSID_AVAIL ||
          wifiStatus == WL_CONNECTION_LOST;
      const bool handshakeTimedOut =
          wifiHandshakeActive && elapsed >= WIFI_HANDSHAKE_TIMEOUT_MS;
      const bool backoffElapsed = elapsed >= wifiRetryDelayMs;

      if ((terminalFailure && backoffElapsed) ||
          (handshakeTimedOut && backoffElapsed) ||
          (!wifiHandshakeActive && wifiStatus == WL_DISCONNECTED && backoffElapsed)) {
        lastWiFiAttemptMs = now;
        wifiHandshakeActive = true;
        WiFi.reconnect();
        if (wifiRetryDelayMs < WIFI_RETRY_MAX_MS) {
          const uint32_t doubled = wifiRetryDelayMs * 2;
          wifiRetryDelayMs =
              doubled > WIFI_RETRY_MAX_MS ? WIFI_RETRY_MAX_MS : doubled;
        }
        char msg[128];
        snprintf(msg, sizeof(msg),
                 "Wi-Fi reconnect requested (status=%d, next backoff=%us); monitoring continues.",
                 static_cast<int>(wifiStatus),
                 static_cast<unsigned int>(wifiRetryDelayMs / 1000));
        logLine(msg);
      } else if (wifiStatus == WL_IDLE_STATUS) {
        wifiHandshakeActive = true;
      }

      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    if (wifiHandshakeActive || wifiRetryDelayMs != WIFI_RETRY_MIN_MS) {
      wifiHandshakeActive = false;
      wifiRetryDelayMs = WIFI_RETRY_MIN_MS;
      logLine("Wi-Fi connected; telemetry uploads active.");
    }

    const uint32_t now = millis();

    // Load next queued transition event only when no prior event awaits retry.
    if (!hasPendingEvent && eventQueue != nullptr &&
        xQueueReceive(eventQueue, &pendingEvent, 0) == pdTRUE) {
      hasPendingEvent = true;
      nextEventRetryMs = now;
    }

    // Prioritize pending transition events in strict FIFO order.
    if (hasPendingEvent && static_cast<int32_t>(now - nextEventRetryMs) >= 0) {
      if (postReading(pendingEvent)) {
        hasPendingEvent = false;
      } else {
        nextEventRetryMs = millis() + EVENT_RETRY_INTERVAL_MS;
        logLine("Transition event retained for retry after reconnect/recovery.");
      }
      continue;
    }

    GasReading reading;
    if (readingQueue == nullptr ||
        xQueueReceive(readingQueue, &reading, pdMS_TO_TICKS(200)) != pdTRUE) {
      continue;
    }

    // Keep only the newest routine reading if multiple arrived while busy.
    GasReading newerReading;
    while (xQueueReceive(readingQueue, &newerReading, 0) == pdTRUE) {
      reading = newerReading;
    }

    // Skip routine telemetry while an older transition event is waiting for retry
    // so the backend always observes ALERT_START / RECOVERY transitions in order.
    if (hasPendingEvent) {
      continue;
    }

    // Check whether a transition event arrived while waiting on readingQueue.
    if (eventQueue != nullptr &&
        xQueueReceive(eventQueue, &pendingEvent, 0) == pdTRUE) {
      hasPendingEvent = true;
      if (postReading(pendingEvent)) {
        hasPendingEvent = false;
      } else {
        nextEventRetryMs = millis() + EVENT_RETRY_INTERVAL_MS;
        logLine("Transition event retained for retry after reconnect/recovery.");
      }
      continue;
    }

    (void)postReading(reading);
  }
}

void setup() {
  pinMode(BUZZER_PIN, OUTPUT);
  setBuzzer(false);
  pinMode(MQ2_PIN, INPUT);
  analogReadResolution(12);
  analogSetPinAttenuation(MQ2_PIN, ADC_11db);

  Serial.begin(115200);
  serialMutex = xSemaphoreCreateMutex();
  deviceBootId = esp_random();
  if (deviceBootId == 0) {
    deviceBootId = 1;
  }
  bootTimeMs = millis();
  lastSensorSampleMs = bootTimeMs - SENSOR_SAMPLE_INTERVAL_MS;
  lastReportScheduleMs = bootTimeMs - REPORT_INTERVAL_MS;
  lastSerialDebugMs = bootTimeMs;

  logLine("MQ-2 Gas Guard starting (adaptive baseline mode).");
  logLine("60s provisional warm-up + 15s clean-air calibration will run before arming alarm.");
  logLine("Type CAL in Serial Monitor after warm-up to manually recalibrate in clean air.");

  readingQueue = xQueueCreate(1, sizeof(GasReading));
  eventQueue = xQueueCreate(EVENT_QUEUE_LENGTH, sizeof(GasReading));
  if (readingQueue == nullptr) {
    logLine("Could not create upload queue; local gas alarm remains active.");
  }
  if (eventQueue == nullptr) {
    logLine("Could not create event queue; local gas alarm remains active.");
  }

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  logLine("Wi-Fi connection started; gas monitoring does not wait for it.");

  if (readingQueue != nullptr) {
    const BaseType_t taskCreated =
        xTaskCreate(networkTask, "gasNetworkTask", 8192, nullptr, 1, nullptr);
    if (taskCreated != pdPASS) {
      logLine("Could not create network task; local gas alarm remains active.");
    }
  }
}

void loop() {
  const uint32_t now = millis();

  handleSerialCommands(now);
  updateSensorAndAlarm(now);
  enqueueLatestReading(now);
  printSensorDebug(now);

  delay(5);
}
