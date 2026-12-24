const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 5000;
const STATUS_NORMAL = 'NORMAL';
const STATUS_LEAKAGE = 'LEAKAGE DETECTED';

const STATE_WARMING_UP = 'WARMING_UP';
const STATE_CALIBRATING = 'CALIBRATING';
const STATE_CALIBRATION_ERROR = 'CALIBRATION_ERROR';
const STATE_NORMAL = 'NORMAL';
const STATE_SUSPECTED = 'SUSPECTED';
const STATE_LEAKAGE = 'LEAKAGE_DETECTED';
const STATE_RECOVERING = 'RECOVERING';

const UINT32_MODULO = 4294967296;
const MAX_PROCESSED_EVENT_KEYS = 200;
const MAX_PENDING_NOTIFICATIONS = 10;
const TELEGRAM_RETRY_BASE_MS = 2000;
const TELEGRAM_RETRY_MAX_MS = 30000;

let isLeakAlertActive = false;
let alertStartedAtMs = null;
let alertBootId = null;
let alertStartUptimeMs = null;
let peakGasValue = null;
let peakDelta = null;
let alertEpoch = 0;

// Idempotency tracking for committed transitions (prevents duplicate alerts and
// duplicate Telegram sends across firmware retries or concurrent POSTs).
const processedEventKeys = new Set();
const processedEventKeyOrder = [];

// FIFO pending Telegram queue so both ALERT_START and RECOVERY retry in order.
const pendingNotifications = [];
let isFlushingNotifications = false;
let retryTimer = null;
let retryDelayMs = TELEGRAM_RETRY_BASE_MS;

function buildEventKey(reading) {
  if (
    reading &&
    typeof reading.bootId === 'number' &&
    reading.bootId > 0 &&
    typeof reading.eventSeq === 'number' &&
    reading.eventSeq > 0
  ) {
    return `ev_${reading.bootId}_${reading.eventSeq}`;
  }
  return null;
}

function recordProcessedEventKey(eventKey) {
  if (!eventKey || processedEventKeys.has(eventKey)) {
    return;
  }
  processedEventKeys.add(eventKey);
  processedEventKeyOrder.push(eventKey);
  while (processedEventKeyOrder.length > MAX_PROCESSED_EVENT_KEYS) {
    const oldest = processedEventKeyOrder.shift();
    processedEventKeys.delete(oldest);
  }
}

function computeUint32Elapsed(startMs, endMs) {
  if (
    typeof startMs !== 'number' ||
    !Number.isFinite(startMs) ||
    typeof endMs !== 'number' ||
    !Number.isFinite(endMs)
  ) {
    return null;
  }
  return ((endMs - startMs) % UINT32_MODULO + UINT32_MODULO) % UINT32_MODULO;
}

function getTelegramConfig() {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();

  if (!botToken || !chatId) {
    return null;
  }

  return { botToken, chatId };
}

function sanitizeText(text, secrets = []) {
  let sanitized = String(text || '');

  for (const secret of secrets) {
    if (secret) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }

  return sanitized;
}

function formatTimestamp(date = new Date()) {
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
}

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

function appendAdaptiveLines(lines, reading) {
  if (typeof reading.baseline === 'number' && Number.isFinite(reading.baseline)) {
    lines.push(`Baseline ADC: ${reading.baseline.toFixed(1)}`);
  }
  if (typeof reading.delta === 'number' && Number.isFinite(reading.delta)) {
    const signedDelta =
      reading.delta >= 0 ? `+${reading.delta.toFixed(1)}` : reading.delta.toFixed(1);
    const percentPart =
      typeof reading.deltaPercent === 'number' && Number.isFinite(reading.deltaPercent)
        ? ` (${reading.deltaPercent >= 0 ? '+' : ''}${reading.deltaPercent.toFixed(1)}%)`
        : '';
    lines.push(`Change vs Baseline: ${signedDelta}${percentPart}`);
  }
  if (
    typeof reading.triggerThreshold === 'number' &&
    Number.isFinite(reading.triggerThreshold)
  ) {
    lines.push(`Dynamic Trigger: +${reading.triggerThreshold.toFixed(1)} ADC`);
  }
}

function formatLeakageAlertMessage(reading, date = new Date()) {
  const buzzerLabel = reading.buzzerStatus ? 'ON' : 'OFF';
  const lines = [
    'GasGuard Alert',
    '',
    'Status: Confirmed gas leakage detected',
    `Filtered ADC Reading: ${Number(reading.gasValue).toFixed(1)}`,
  ];

  if (typeof reading.rawValue === 'number' && Number.isFinite(reading.rawValue)) {
    lines.push(`Raw ADC Sample: ${reading.rawValue}`);
  }

  appendAdaptiveLines(lines, reading);
  lines.push(`Buzzer Status: ${buzzerLabel}`);
  lines.push(`Timestamp: ${formatTimestamp(date)}`);
  lines.push('');
  lines.push('Please check and ventilate the area immediately.');

  return lines.join('\n');
}

function formatRecoveryAlertMessage(reading, context = {}, date = new Date()) {
  const buzzerLabel = reading.buzzerStatus ? 'ON' : 'OFF';
  const lines = [
    'GasGuard Recovery',
    '',
    'Status: Gas response returned to normal baseline',
    `Filtered ADC Reading: ${Number(reading.gasValue).toFixed(1)}`,
  ];

  appendAdaptiveLines(lines, reading);

  if (typeof context.peakGasValue === 'number' && Number.isFinite(context.peakGasValue)) {
    lines.push(`Peak ADC During Alert: ${context.peakGasValue.toFixed(1)}`);
  }
  if (typeof context.peakDelta === 'number' && Number.isFinite(context.peakDelta)) {
    lines.push(`Peak Change Above Baseline: +${context.peakDelta.toFixed(1)}`);
  }
  const durationLabel = formatDuration(context.durationMs);
  if (durationLabel) {
    lines.push(`Alert Duration: ${durationLabel}`);
  }

  lines.push(`Buzzer Status: ${buzzerLabel}`);
  lines.push(`Timestamp: ${formatTimestamp(date)}`);

  return lines.join('\n');
}

async function sendTelegramMessage(text, config = getTelegramConfig()) {
  if (!config) {
    throw new Error(
      'Telegram credentials are not configured in backend/.env.',
    );
  }

  const endpoint = `${TELEGRAM_API_BASE_URL}/bot${config.botToken}/sendMessage`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      chat_id: config.chatId,
      text,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    let description = '';

    try {
      const payload = await response.json();
      if (payload && typeof payload.description === 'string') {
        description = sanitizeText(payload.description, [
          config.botToken,
          config.chatId,
        ]);
      }
    } catch {
      // Ignore non-JSON error bodies from Telegram.
    }

    const detail = description ? ` - ${description}` : '';
    throw new Error(`Telegram API responded with status ${response.status}${detail}`);
  }
}

function classifyReadingForAlert(reading) {
  const detectionState = reading.detectionState;

  // Never trigger or clear an active alert during warm-up, calibration,
  // calibration error (unarmed), or transient suspected states.
  if (
    detectionState === STATE_WARMING_UP ||
    detectionState === STATE_CALIBRATING ||
    detectionState === STATE_CALIBRATION_ERROR ||
    detectionState === STATE_SUSPECTED
  ) {
    return 'IGNORE';
  }

  if (detectionState === STATE_RECOVERING) {
    return 'ACTIVE';
  }

  if (
    detectionState === STATE_LEAKAGE ||
    reading.gasStatus === STATUS_LEAKAGE
  ) {
    return 'ACTIVE';
  }

  if (
    detectionState === STATE_NORMAL ||
    reading.gasStatus === STATUS_NORMAL
  ) {
    return 'NORMAL';
  }

  return 'IGNORE';
}

function snapshotAlertState() {
  return {
    isLeakAlertActive,
    alertStartedAtMs,
    alertBootId,
    alertStartUptimeMs,
    peakGasValue,
    peakDelta,
    alertEpoch,
  };
}

function restoreAlertState(snapshot) {
  if (!snapshot) return;
  isLeakAlertActive = snapshot.isLeakAlertActive;
  alertStartedAtMs = snapshot.alertStartedAtMs;
  alertBootId = snapshot.alertBootId;
  alertStartUptimeMs = snapshot.alertStartUptimeMs;
  peakGasValue = snapshot.peakGasValue;
  peakDelta = snapshot.peakDelta;
  alertEpoch = snapshot.alertEpoch;
}

function evaluateAlertTransition(reading, nowMs = Date.now()) {
  if (!reading || typeof reading !== 'object') {
    return { transition: null, shouldSendTelegram: false, eventKey: null, context: {} };
  }

  const eventKey = buildEventKey(reading);
  if (eventKey && processedEventKeys.has(eventKey)) {
    return {
      transition: null,
      shouldSendTelegram: false,
      eventKey,
      duplicateEvent: true,
      context: {},
    };
  }

  const classification = classifyReadingForAlert(reading);

  if (classification === 'IGNORE') {
    return { transition: null, shouldSendTelegram: false, eventKey, context: {} };
  }

  if (classification === 'ACTIVE') {
    if (!isLeakAlertActive) {
      isLeakAlertActive = true;
      alertStartedAtMs = nowMs;
      alertBootId =
        typeof reading.bootId === 'number' && reading.bootId > 0
          ? reading.bootId
          : null;
      alertStartUptimeMs =
        alertBootId !== null && typeof reading.uptimeMs === 'number'
          ? reading.uptimeMs
          : null;
      peakGasValue = reading.gasValue;
      peakDelta =
        typeof reading.delta === 'number' && Number.isFinite(reading.delta)
          ? reading.delta
          : null;
      alertEpoch += 1;

      return {
        transition: 'ALERT_START',
        shouldSendTelegram: true,
        eventKey,
        epoch: alertEpoch,
        context: {},
      };
    }

    // If the device rebooted during an active leak, reset device uptime reference
    // safely so we never subtract uptimes from two different boot sessions.
    if (
      typeof reading.bootId === 'number' &&
      reading.bootId > 0 &&
      reading.bootId !== alertBootId
    ) {
      alertBootId = reading.bootId;
      alertStartUptimeMs =
        typeof reading.uptimeMs === 'number' ? reading.uptimeMs : null;
    }

    // Track peak response while alert remains active.
    if (
      typeof reading.gasValue === 'number' &&
      (peakGasValue === null || reading.gasValue > peakGasValue)
    ) {
      peakGasValue = reading.gasValue;
    }
    if (
      typeof reading.delta === 'number' &&
      Number.isFinite(reading.delta) &&
      (peakDelta === null || reading.delta > peakDelta)
    ) {
      peakDelta = reading.delta;
    }

    return {
      transition: null,
      shouldSendTelegram: false,
      eventKey,
      epoch: alertEpoch,
      context: {},
    };
  }

  // classification === 'NORMAL'
  if (isLeakAlertActive) {
    // Prefer device-computed duration (rollover-safe on ESP32), then same-boot
    // uptime difference, and fall back to backend arrival time only for legacy payloads.
    let durationMs = null;
    let durationSource = 'backend_arrival';

    if (
      typeof reading.eventDurationMs === 'number' &&
      Number.isFinite(reading.eventDurationMs)
    ) {
      durationMs = reading.eventDurationMs;
      durationSource = 'device_duration';
    } else if (
      alertBootId !== null &&
      typeof reading.bootId === 'number' &&
      reading.bootId === alertBootId &&
      alertStartUptimeMs !== null &&
      typeof reading.uptimeMs === 'number'
    ) {
      durationMs = computeUint32Elapsed(alertStartUptimeMs, reading.uptimeMs);
      durationSource = 'device_uptime';
    } else if (alertStartedAtMs !== null) {
      durationMs = Math.max(0, nowMs - alertStartedAtMs);
      durationSource = 'backend_arrival';
    }

    const context = {
      durationMs,
      durationSource,
      peakGasValue,
      peakDelta,
    };

    isLeakAlertActive = false;
    alertStartedAtMs = null;
    alertBootId = null;
    alertStartUptimeMs = null;
    peakGasValue = null;
    peakDelta = null;
    alertEpoch += 1;

    return {
      transition: 'RECOVERY',
      shouldSendTelegram: true,
      eventKey,
      epoch: alertEpoch,
      context,
    };
  }

  return { transition: null, shouldSendTelegram: false, eventKey, context: {} };
}

function scheduleQueueRetry() {
  if (retryTimer !== null || pendingNotifications.length === 0) {
    return;
  }

  const delay = retryDelayMs;
  retryDelayMs = Math.min(TELEGRAM_RETRY_MAX_MS, retryDelayMs * 2);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushNotificationQueue();
  }, delay);

  if (typeof retryTimer.unref === 'function') {
    retryTimer.unref();
  }
}

async function flushNotificationQueue() {
  if (isFlushingNotifications || pendingNotifications.length === 0) {
    return { sentCount: 0, remaining: pendingNotifications.length };
  }

  const config = getTelegramConfig();
  if (!config) {
    console.warn(
      'Telegram notification skipped: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing in backend/.env.',
    );
    pendingNotifications.length = 0;
    return { sentCount: 0, remaining: 0, reason: 'missing_config' };
  }

  isFlushingNotifications = true;
  let sentCount = 0;

  try {
    while (pendingNotifications.length > 0) {
      const item = pendingNotifications[0];
      try {
        await sendTelegramMessage(item.message, config);
        pendingNotifications.shift();
        sentCount += 1;
        retryDelayMs = TELEGRAM_RETRY_BASE_MS;
      } catch (error) {
        const safeMessage = sanitizeText(
          error && error.message ? error.message : 'Unknown error',
          [config.botToken, config.chatId],
        );
        console.error(
          `Failed to send Telegram ${item.type} notification (will retry in order): ${safeMessage}`,
        );
        scheduleQueueRetry();
        return {
          sentCount,
          remaining: pendingNotifications.length,
          reason: 'send_failed',
        };
      }
    }
    return { sentCount, remaining: 0 };
  } finally {
    isFlushingNotifications = false;
  }
}

async function sendTransitionNotification(reading, evaluation) {
  if (!evaluation || !evaluation.shouldSendTelegram || !evaluation.transition) {
    return { sent: false, reason: 'no_notification_needed' };
  }

  const isRecovery = evaluation.transition === 'RECOVERY';
  const message = isRecovery
    ? formatRecoveryAlertMessage(reading, evaluation.context)
    : formatLeakageAlertMessage(reading);

  const queueKey =
    evaluation.eventKey ||
    `${evaluation.transition}_${evaluation.epoch}`;

  if (pendingNotifications.some((item) => item.key === queueKey)) {
    return { sent: false, reason: 'already_queued' };
  }

  if (pendingNotifications.length >= MAX_PENDING_NOTIFICATIONS) {
    pendingNotifications.shift();
  }

  pendingNotifications.push({
    key: queueKey,
    type: isRecovery ? 'RECOVERY' : 'ALERT_START',
    message,
  });

  const result = await flushNotificationQueue();
  return {
    sent: result.sentCount > 0 && result.remaining === 0,
    queued: result.remaining > 0,
    type: isRecovery ? 'RECOVERY' : 'ALERT_START',
    reason: result.reason,
  };
}

async function notifyGasReading(reading) {
  const evaluation = evaluateAlertTransition(reading);
  if (evaluation.transition && evaluation.eventKey) {
    recordProcessedEventKey(evaluation.eventKey);
  }
  return sendTransitionNotification(reading, evaluation);
}

function hydrateAlertState(latestReading) {
  if (!latestReading || typeof latestReading !== 'object') {
    return;
  }

  const classification = classifyReadingForAlert(latestReading);
  if (classification === 'ACTIVE') {
    isLeakAlertActive = true;
    alertStartedAtMs =
      typeof latestReading.timestamp === 'number'
        ? latestReading.timestamp
        : Date.now();
    alertBootId =
      typeof latestReading.bootId === 'number' && latestReading.bootId > 0
        ? latestReading.bootId
        : null;
    alertStartUptimeMs =
      alertBootId !== null && typeof latestReading.uptimeMs === 'number'
        ? latestReading.uptimeMs
        : null;
    peakGasValue =
      typeof latestReading.gasValue === 'number' ? latestReading.gasValue : null;
    peakDelta =
      typeof latestReading.delta === 'number' ? latestReading.delta : null;
    alertEpoch += 1;

    const key = buildEventKey(latestReading);
    if (key) {
      recordProcessedEventKey(key);
    }
  }
}

function getAlertState() {
  return {
    isLeakAlertActive,
    alertStartedAtMs,
    alertBootId,
    alertStartUptimeMs,
    peakGasValue,
    peakDelta,
    pendingNotificationCount: pendingNotifications.length,
    processedEventKeyCount: processedEventKeys.size,
  };
}

function resetAlertState() {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  isLeakAlertActive = false;
  alertStartedAtMs = null;
  alertBootId = null;
  alertStartUptimeMs = null;
  peakGasValue = null;
  peakDelta = null;
  alertEpoch += 1;
  processedEventKeys.clear();
  processedEventKeyOrder.length = 0;
  pendingNotifications.length = 0;
  isFlushingNotifications = false;
  retryDelayMs = TELEGRAM_RETRY_BASE_MS;
}

module.exports = {
  buildEventKey,
  computeUint32Elapsed,
  evaluateAlertTransition,
  flushNotificationQueue,
  formatLeakageAlertMessage,
  formatRecoveryAlertMessage,
  getAlertState,
  hydrateAlertState,
  notifyGasReading,
  recordProcessedEventKey,
  resetAlertState,
  restoreAlertState,
  sendTelegramMessage,
  sendTransitionNotification,
  snapshotAlertState,
};
