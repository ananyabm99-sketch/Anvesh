const CHART_WIDTH = 760;
const CHART_HEIGHT = 250;
const PADDING = { top: 16, right: 18, bottom: 34, left: 48 };
const MIN_ADC = 0;
const MAX_ADC = 4095;
const MIN_VISIBLE_SPAN = 180;

function formatTickTime(timestamp) {
  if (!Number.isFinite(timestamp)) {
    return '--';
  }

  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(timestamp));
}

function getPointClass(reading) {
  const state = reading.detectionState;
  if (state === 'LEAKAGE_DETECTED' || state === 'RECOVERING' || reading.gasStatus === 'LEAKAGE DETECTED') {
    return 'chart-point chart-point-alert';
  }
  if (state === 'SUSPECTED') {
    return 'chart-point chart-point-warn';
  }
  if (state === 'CALIBRATION_ERROR') {
    return 'chart-point chart-point-fault';
  }
  if (state === 'WARMING_UP' || state === 'CALIBRATING') {
    return 'chart-point chart-point-prep';
  }
  return 'chart-point';
}

function buildSegmentedPath(points, getY) {
  let path = '';
  let drawing = false;

  for (const point of points) {
    const y = getY(point);
    if (y === null) {
      drawing = false;
      continue;
    }
    path += `${drawing ? 'L' : 'M'} ${point.x} ${y} `;
    drawing = true;
  }

  return path.trim();
}

export default function HistoryChart({ readings, loading }) {
  const points = readings.slice(-40);
  const plotWidth = CHART_WIDTH - PADDING.left - PADDING.right;
  const plotHeight = CHART_HEIGHT - PADDING.top - PADDING.bottom;

  const values = [];
  for (const reading of points) {
    values.push(Math.max(MIN_ADC, Math.min(MAX_ADC, reading.gasValue)));
    if (
      reading.baselineCalibrated &&
      typeof reading.baseline === 'number' &&
      Number.isFinite(reading.baseline)
    ) {
      values.push(Math.max(MIN_ADC, Math.min(MAX_ADC, reading.baseline)));
      if (
        typeof reading.triggerThreshold === 'number' &&
        Number.isFinite(reading.triggerThreshold)
      ) {
        values.push(
          Math.max(MIN_ADC, Math.min(MAX_ADC, reading.baseline + reading.triggerThreshold)),
        );
      }
    }
  }

  let yMin = MIN_ADC;
  let yMax = MAX_ADC;
  if (values.length > 0) {
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const center = (rawMin + rawMax) / 2;
    const span = Math.max(MIN_VISIBLE_SPAN, (rawMax - rawMin) * 1.35);
    yMin = Math.max(MIN_ADC, Math.floor((center - span / 2) / 10) * 10);
    yMax = Math.min(MAX_ADC, Math.ceil((center + span / 2) / 10) * 10);
    if (yMax - yMin < 40) {
      yMax = Math.min(MAX_ADC, yMin + 40);
    }
  }

  const yRange = Math.max(1, yMax - yMin);
  const toY = (value) => {
    const clamped = Math.max(yMin, Math.min(yMax, value));
    return PADDING.top + plotHeight - ((clamped - yMin) / yRange) * plotHeight;
  };

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) =>
    Math.round(yMin + ratio * (yMax - yMin)),
  );

  const coordinates = points.map((reading, index) => {
    const x =
      PADDING.left +
      (points.length <= 1 ? plotWidth / 2 : (index / (points.length - 1)) * plotWidth);
    const y = toY(reading.gasValue);
    const hasBaseline =
      reading.baselineCalibrated !== false &&
      typeof reading.baseline === 'number' &&
      Number.isFinite(reading.baseline) &&
      reading.baseline > 0;
    const baselineY = hasBaseline ? toY(reading.baseline) : null;
    const triggerY =
      hasBaseline &&
      typeof reading.triggerThreshold === 'number' &&
      Number.isFinite(reading.triggerThreshold)
        ? toY(reading.baseline + reading.triggerThreshold)
        : null;

    return { x, y, baselineY, triggerY, reading };
  });

  const linePath = coordinates
    .map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`)
    .join(' ');
  const areaPath =
    coordinates.length > 0
      ? `${linePath} L ${coordinates[coordinates.length - 1].x} ${
          CHART_HEIGHT - PADDING.bottom
        } L ${coordinates[0].x} ${CHART_HEIGHT - PADDING.bottom} Z`
      : '';
  const baselinePath = buildSegmentedPath(coordinates, (point) => point.baselineY);
  const triggerPath = buildSegmentedPath(coordinates, (point) => point.triggerY);

  if (points.length === 0) {
    return (
      <div className="chart-empty">
        <span className="empty-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M3 17.5 8.5 12l4 3 7.5-8" />
            <path d="M15.5 7H20v4.5" />
          </svg>
        </span>
        <strong>{loading ? 'Loading reading history' : 'No history available yet'}</strong>
        <span>
          {loading
            ? 'Fetching recent readings from the backend.'
            : 'Readings will appear here after the ESP32 uploads them.'}
        </span>
      </div>
    );
  }

  return (
    <div className="chart-wrap">
      <svg
        className="history-chart"
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label="Recent MQ-2 filtered gas readings, baseline, and dynamic trigger threshold over time"
      >
        <defs>
          <linearGradient id="chart-area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#f28a3a" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#f28a3a" stopOpacity="0" />
          </linearGradient>
        </defs>
        {yTicks.map((tick) => {
          const y = toY(tick);
          return (
            <g key={tick} className="chart-grid-row">
              <line x1={PADDING.left} x2={CHART_WIDTH - PADDING.right} y1={y} y2={y} />
              <text x={PADDING.left - 10} y={y + 4} textAnchor="end">
                {tick.toLocaleString()}
              </text>
            </g>
          );
        })}
        <path d={areaPath} className="chart-area" />
        {baselinePath && <path d={baselinePath} className="chart-baseline-line" />}
        {triggerPath && <path d={triggerPath} className="chart-trigger-line" />}
        <path d={linePath} className="chart-line" />
        {coordinates.map((point) => (
          <circle
            key={point.reading.id}
            className={getPointClass(point.reading)}
            cx={point.x}
            cy={point.y}
            r="3.2"
          />
        ))}
        {coordinates.length > 0 && (
          <>
            <text
              className="chart-time"
              x={coordinates[0].x}
              y={CHART_HEIGHT - 8}
              textAnchor="start"
            >
              {formatTickTime(coordinates[0].reading.timestamp)}
            </text>
            <text
              className="chart-time"
              x={coordinates[coordinates.length - 1].x}
              y={CHART_HEIGHT - 8}
              textAnchor="end"
            >
              {formatTickTime(coordinates[coordinates.length - 1].reading.timestamp)}
            </text>
          </>
        )}
      </svg>
      <div className="chart-legend">
        <span className="legend-item">
          <span className="legend-key" />
          Filtered ADC
        </span>
        {baselinePath && (
          <span className="legend-item">
            <span className="legend-key legend-baseline" />
            Baseline
          </span>
        )}
        {triggerPath && (
          <span className="legend-item">
            <span className="legend-key legend-trigger" />
            Dynamic trigger
          </span>
        )}
        <span className="chart-range">
          Auto scale {yMin.toLocaleString()}–{yMax.toLocaleString()} ADC
        </span>
      </div>
    </div>
  );
}
