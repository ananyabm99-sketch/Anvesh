import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  DEFAULT_ALERTS_LIMIT,
  DEFAULT_READINGS_LIMIT,
  fetchAlerts,
  fetchLatestReading,
  fetchReadings,
} from './api.js';
import HistoryChart from './components/HistoryChart.jsx';

const LATEST_REFRESH_MS = 2000;
const HISTORY_REFRESH_MS = 10000;

function formatTimestamp(timestamp) {
  if (!Number.isFinite(timestamp)) {
    return 'Waiting for first reading';
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(timestamp));
}

function formatNumber(value, digits = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return value.toFixed(digits);
}

function formatSigned(value, digits = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function formatDuration(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
}

function getEffectiveState(reading) {
  if (!reading) return null;
  if (typeof reading.detectionState === 'string') {
    return reading.detectionState;
  }
  return reading.gasStatus === 'LEAKAGE DETECTED' ? 'LEAKAGE_DETECTED' : 'NORMAL';
}

const STATE_META = {
  WARMING_UP: {
    label: 'WARMING UP',
    tone: 'prep',
    description: 'Sensor heater warm-up in progress (provisional 60s demo window). Alerts muted.',
  },
  CALIBRATING: {
    label: 'CALIBRATING',
    tone: 'prep',
    description: 'Measuring provisional clean-air baseline & noise floor (15s). Alerts muted.',
  },
  CALIBRATION_ERROR: {
    label: 'CALIBRATION ERROR (UNARMED)',
    tone: 'fault',
    description:
      'Clean-air baseline remained unstable after retries. Gas alarm is UNARMED — auto-retrying after cooldown (or send CAL in Serial Monitor).',
  },
  NORMAL: {
    label: 'NORMAL',
    tone: 'normal',
    description: 'Filtered reading is within the adaptive clean-air band.',
  },
  SUSPECTED: {
    label: 'SUSPECTED',
    tone: 'warn',
    description: 'Gas response rose above the small-change band. Confirming; baseline locked.',
  },
  LEAKAGE_DETECTED: {
    label: 'LEAKAGE DETECTED',
    tone: 'alert',
    description: 'Confirmed gas response above dynamic threshold. Buzzer ON; baseline locked.',
  },
  RECOVERING: {
    label: 'RECOVERING',
    tone: 'warn',
    description: 'Below recovery threshold; confirming return to normal. Baseline remains locked.',
  },
};

function ConnectionIndicator({ state }) {
  const labels = {
    connecting: 'Connecting',
    connected: 'Backend online',
    degraded: 'Backend responding with errors',
    disconnected: 'Disconnected',
  };

  return (
    <div className={`connection-indicator connection-${state}`} role="status">
      <span className="connection-dot" />
      <span>{labels[state]}</span>
    </div>
  );
}

function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32">
        <path d="M16 3 27 7v8c0 7.2-4.4 11.8-11 14-6.6-2.2-11-6.8-11-14V7l11-4Z" />
        <path d="M16 9v8m0 5h.01" />
      </svg>
    </span>
  );
}

function MetricCard({ label, value, detail, badge, icon, tone = 'default' }) {
  return (
    <article className={`metric-card metric-${tone}`}>
      <div className="metric-heading">
        <span>{label}</span>
        {badge ? (
          badge
        ) : (
          <span className="metric-icon" aria-hidden="true">
            {icon}
          </span>
        )}
      </div>
      <div className="metric-value">{value}</div>
      <div className="metric-detail">{detail}</div>
    </article>
  );
}

function StatusBadge({ status, detectionState }) {
  const effectiveState =
    detectionState ||
    (!status
      ? null
      : status === 'LEAKAGE DETECTED'
        ? 'LEAKAGE_DETECTED'
        : 'NORMAL');

  if (!effectiveState) {
    return <span className="status-badge status-unknown">AWAITING DATA</span>;
  }

  const meta = STATE_META[effectiveState] || {
    label: effectiveState,
    tone: 'unknown',
  };

  return (
    <span className={`status-badge status-${meta.tone}`}>
      <span className="status-indicator" />
      {meta.label}
    </span>
  );
}

function RecentReadings({ readings, loading }) {
  const recent = [...readings].reverse().slice(0, 7);

  return (
    <section className="panel recent-panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">LIVE FEED</span>
          <h2>Recent readings</h2>
        </div>
        <span className="panel-count">
          Latest {readings.length} / {DEFAULT_READINGS_LIMIT}
        </span>
      </div>

      {recent.length === 0 ? (
        <div className="recent-empty">
          {loading ? 'Loading sensor readings…' : 'No sensor readings have been recorded.'}
        </div>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">ADC</th>
                <th scope="col">Delta</th>
                <th scope="col">State</th>
                <th scope="col">Buzzer</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((reading) => (
                <tr key={reading.id}>
                  <td className="reading-time">{formatTimestamp(reading.timestamp)}</td>
                  <td className="reading-number">{formatNumber(reading.gasValue, 1)}</td>
                  <td className="reading-number reading-delta">
                    {reading.baselineCalibrated ? formatSigned(reading.delta, 1) : '—'}
                  </td>
                  <td>
                    <StatusBadge
                      status={reading.gasStatus}
                      detectionState={reading.detectionState}
                    />
                  </td>
                  <td>
                    <span
                      className={`buzzer-state ${reading.buzzerStatus ? 'buzzer-on' : ''}`}
                    >
                      <span className="buzzer-dot" />
                      {reading.buzzerStatus ? 'ON' : 'OFF'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AlertEventsPanel({ alerts, loading }) {
  return (
    <section className="panel alerts-panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">ALERT LIFECYCLE</span>
          <h2>Confirmed alert events</h2>
        </div>
        <span className="panel-count">
          Latest {alerts.length} / {DEFAULT_ALERTS_LIMIT}
        </span>
      </div>

      {alerts.length === 0 ? (
        <div className="recent-empty alerts-empty">
          {loading
            ? 'Loading alert events…'
            : 'No confirmed leakage or recovery events recorded yet.'}
        </div>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Event</th>
                <th scope="col">ADC</th>
                <th scope="col">Baseline</th>
                <th scope="col">Delta</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {alerts.slice(0, 10).map((alert) => {
                const isStart = alert.type === 'ALERT_START';
                const durationLabel = formatDuration(alert.durationMs);
                return (
                  <tr key={alert.id}>
                    <td className="reading-time">{formatTimestamp(alert.timestamp)}</td>
                    <td>
                      <span
                        className={`status-badge ${isStart ? 'status-alert' : 'status-normal'}`}
                      >
                        <span className="status-indicator" />
                        {isStart ? 'ALERT START' : 'RECOVERED'}
                      </span>
                    </td>
                    <td className="reading-number">{formatNumber(alert.gasValue, 1)}</td>
                    <td className="reading-number">
                      {typeof alert.baseline === 'number'
                        ? formatNumber(alert.baseline, 1)
                        : '—'}
                    </td>
                    <td className="reading-number reading-delta">
                      {typeof alert.delta === 'number'
                        ? formatSigned(alert.delta, 1)
                        : '—'}
                    </td>
                    <td className="reading-detail-cell">
                      {isStart
                        ? typeof alert.triggerThreshold === 'number'
                          ? `Trigger +${alert.triggerThreshold.toFixed(1)}`
                          : 'Confirmed'
                        : durationLabel
                          ? `Duration ${durationLabel}`
                          : 'Back to normal'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function App() {
  const [latest, setLatest] = useState(null);
  const [readings, setReadings] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [connection, setConnection] = useState('connecting');
  const [error, setError] = useState('');
  const lastHistoryRefresh = useRef(0);

  useEffect(() => {
    let disposed = false;
    let timer;
    let activeController;

    async function refresh() {
      activeController = new AbortController();
      const requestTimeout = window.setTimeout(() => activeController.abort(), 6000);

      try {
        const latestReading = await fetchLatestReading(activeController.signal);
        if (disposed) return;
        setLatest(latestReading);

        const now = Date.now();
        if (now - lastHistoryRefresh.current >= HISTORY_REFRESH_MS) {
          const [history, alertHistory] = await Promise.all([
            fetchReadings(activeController.signal, DEFAULT_READINGS_LIMIT),
            fetchAlerts(activeController.signal, DEFAULT_ALERTS_LIMIT),
          ]);
          if (disposed) return;
          setReadings(history);
          setAlerts(alertHistory);
          lastHistoryRefresh.current = Date.now();
        }

        setConnection('connected');
        setError('');
      } catch (requestError) {
        if (disposed) return;

        if (requestError.name === 'AbortError') {
          setConnection('disconnected');
          setError('Backend request timed out. Retrying automatically.');
          return;
        }

        if (requestError instanceof ApiError) {
          setConnection(requestError.status >= 500 ? 'degraded' : 'connected');
          setError(requestError.message);
        } else {
          setConnection('disconnected');
          setError('Cannot reach the backend. Retrying automatically.');
        }
      } finally {
        window.clearTimeout(requestTimeout);
        if (!disposed) {
          timer = window.setTimeout(refresh, LATEST_REFRESH_MS);
        }
      }
    }

    refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      activeController?.abort();
    };
  }, []);

  const hasReading = latest !== null;
  const effectiveState = getEffectiveState(latest);
  const stateMeta = effectiveState ? STATE_META[effectiveState] : null;
  const isAlert = effectiveState === 'LEAKAGE_DETECTED';
  const isCalibrationError = effectiveState === 'CALIBRATION_ERROR';
  const isWarn = effectiveState === 'SUSPECTED' || effectiveState === 'RECOVERING';
  const buzzerOn = hasReading ? latest.buzzerStatus : null;
  const hasAdaptiveData =
    hasReading &&
    typeof latest.baseline === 'number' &&
    Number.isFinite(latest.baseline);
  const isCalibrated = hasReading && latest.baselineCalibrated === true;
  const baselineLocked = hasReading && latest.baselineLocked === true;
  const chartReadings = readings.slice(-40);
  const initialLoading = connection === 'connecting' && readings.length === 0;

  const baselineBadge = hasAdaptiveData ? (
    <span
      className={`mini-pill ${
        isCalibrationError
          ? 'pill-fault'
          : !isCalibrated
            ? 'pill-prep'
            : baselineLocked
              ? 'pill-lock'
              : 'pill-adapt'
      }`}
    >
      {isCalibrationError
        ? 'UNARMED'
        : !isCalibrated
          ? 'UNCALIBRATED'
          : baselineLocked
            ? 'LOCKED'
            : 'ADAPTING'}
    </span>
  ) : null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <BrandMark />
          <div className="brand-copy">
            <span className="brand-name">GAS GUARD</span>
            <span className="brand-model">ADAPTIVE MQ-2 MONITORING SYSTEM</span>
          </div>
        </div>

        <div className="topbar-right">
          <span className="live-label">
            <span className="live-pulse" />
            LIVE MONITORING
          </span>
          <ConnectionIndicator state={connection} />
        </div>
      </header>

      <main className="main-content">
        <section className="page-intro">
          <div>
            <span className="eyebrow">OPERATIONS / ADAPTIVE GAS SENSING</span>
            <h1>Monitoring overview</h1>
            <p>
              Baseline-relative telemetry with noise filtering, confirmation windows,
              and local fail-safe alarm control.
            </p>
          </div>
          <div className="refresh-note">
            <span className="refresh-icon" aria-hidden="true">↻</span>
            Latest · 2s · History · 10s
          </div>
        </section>

        {error && (
          <div className={`notice notice-${connection}`} role="alert">
            <span className="notice-mark" aria-hidden="true">!</span>
            <span>{error}</span>
          </div>
        )}

        {isCalibrationError && (
          <div className="notice notice-fault" role="alert">
            <span className="notice-mark" aria-hidden="true">!</span>
            <span>
              <strong>Detection UNARMED — Calibration Error:</strong> Sensor readings
              remained unstable after clean-air calibration retries. Check sensor wiring,
              5 V power stability, and ambient air. The ESP32 will retry automatically
              after cooldown.
            </span>
          </div>
        )}

        <section className="overview-grid" aria-label="Current sensor state">
          <article className="panel reading-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">FILTERED SENSOR VALUE</span>
                <h2>MQ-2 gas reading</h2>
              </div>
              <span className="sensor-tag">MQ-2 <span>·</span> GPIO 34</span>
            </div>

            <div className="reading-main">
              <span className="reading-value">
                {hasReading ? formatNumber(latest.gasValue, 1) : '—'}
              </span>
              <span className="reading-unit">
                ADC <span>/</span> 4095
                {hasReading && typeof latest.rawValue === 'number' && (
                  <> · raw {latest.rawValue}</>
                )}
              </span>
            </div>

            <div
              className="reading-track"
              role="progressbar"
              aria-label="Filtered ADC reading"
              aria-valuemin="0"
              aria-valuemax="4095"
              aria-valuenow={hasReading ? Math.round(latest.gasValue) : 0}
            >
              <span
                className={`reading-track-fill ${
                  isAlert
                    ? 'reading-track-alert'
                    : isWarn
                      ? 'reading-track-warn'
                      : ''
                }`}
                style={{ width: `${hasReading ? (latest.gasValue / 4095) * 100 : 0}%` }}
              />
            </div>
            <div className="reading-scale">
              <span>0</span>
              <span>
                {hasReading
                  ? isCalibrationError
                    ? 'UNARMED · CALIBRATION ERROR'
                    : isCalibrated
                      ? `DELTA ${formatSigned(latest.delta, 1)} ADC`
                      : 'PROVISIONAL STARTUP'
                  : 'NO DATA YET'}
              </span>
              <span>4095</span>
            </div>
          </article>

          <article
            className={`panel gas-status-panel ${
              stateMeta ? `gas-status-${stateMeta.tone}` : ''
            }`}
          >
            <div className="panel-heading">
              <div>
                <span className="eyebrow">ADAPTIVE GAS STATUS</span>
                <h2>Detection state</h2>
              </div>
              <span className="signal-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M12 3v2m0 14v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M3 12h2m14 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" />
                  <circle cx="12" cy="12" r="4" />
                </svg>
              </span>
            </div>
            <div className="gas-status-content">
              <span className={`status-orb orb-${stateMeta ? stateMeta.tone : 'unknown'}`}>
                <span />
              </span>
              <div>
                <StatusBadge
                  status={hasReading ? latest.gasStatus : null}
                  detectionState={effectiveState}
                />
                <p>
                  {stateMeta
                    ? stateMeta.description
                    : 'Waiting for the first Firebase-backed reading'}
                </p>
              </div>
            </div>
            <div className="status-footnote">
              Local alarm detection and buzzer control remain on the ESP32 even offline.
            </div>
          </article>

          <MetricCard
            label="BASELINE"
            value={hasAdaptiveData ? formatNumber(latest.baseline, 1) : '—'}
            detail={
              hasAdaptiveData
                ? isCalibrationError
                  ? 'Calibration failed — alarm unarmed'
                  : isCalibrated
                    ? baselineLocked
                      ? 'Adaptation paused (protected)'
                      : 'Slow drift tracking active'
                    : 'Provisional calibration pending'
                : 'Legacy reading without baseline'
            }
            badge={baselineBadge}
            tone={
              isCalibrationError
                ? 'fault'
                : isCalibrated && baselineLocked
                  ? 'warn'
                  : 'default'
            }
          />

          <MetricCard
            label="CHANGE VS BASELINE"
            value={isCalibrated ? formatSigned(latest.delta, 1) : '—'}
            detail={
              isCalibrated
                ? `${formatSigned(latest.deltaPercent, 1)}% relative to clean air`
                : 'Available after calibration'
            }
            tone={isAlert ? 'alert' : isWarn ? 'warn' : 'default'}
            icon={
              <svg viewBox="0 0 24 24">
                <path d="M4 17l6-6 4 4 6-8" />
              </svg>
            }
          />

          <MetricCard
            label="DYNAMIC THRESHOLDS"
            value={
              isCalibrated && typeof latest.triggerThreshold === 'number'
                ? `+${latest.triggerThreshold.toFixed(1)}`
                : '—'
            }
            detail={
              isCalibrated && typeof latest.recoveryThreshold === 'number'
                ? `Recovery +${latest.recoveryThreshold.toFixed(1)} · σ ${formatNumber(
                    latest.noiseFloor,
                    1,
                  )}`
                : 'Derived from noise floor & baseline'
            }
            icon={
              <svg viewBox="0 0 24 24">
                <path d="M4 8h16M4 16h16M9 5v6m6 2v6" />
              </svg>
            }
          />

          <MetricCard
            label="BUZZER"
            value={buzzerOn === null ? '—' : buzzerOn ? 'ON' : 'OFF'}
            detail={
              buzzerOn === null
                ? 'No reading received'
                : hasReading
                  ? `Updated ${formatTimestamp(latest.timestamp)}`
                  : 'Local ESP32 alarm state'
            }
            tone={buzzerOn ? 'alert' : 'default'}
            icon={
              <svg viewBox="0 0 24 24">
                <path d="M4 10v4h4l5 4V6l-5 4H4Z" />
                <path d="M17 9a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12" />
              </svg>
            }
          />
        </section>

        <section className="lower-grid">
          <article className="panel chart-panel">
            <div className="panel-heading chart-heading">
              <div>
                <span className="eyebrow">TELEMETRY</span>
                <h2>Reading history & baseline</h2>
              </div>
              <span className="history-refresh">
                Latest {readings.length} readings · 10 sec
              </span>
            </div>
            <HistoryChart readings={chartReadings} loading={initialLoading} />
          </article>

          <RecentReadings readings={readings} loading={initialLoading} />
        </section>

        <section className="alerts-section">
          <AlertEventsPanel alerts={alerts} loading={initialLoading} />
        </section>

        <footer className="page-footer">
          <span>
            <span className="footer-dot" /> 60s warm-up + 15s calibration are provisional
            for demo testing (not certified gas PPM)
          </span>
          <span>
            MQ-2 GAS GUARD <span className="footer-separator">/</span> ESP32
          </span>
        </footer>
      </main>
    </div>
  );
}
