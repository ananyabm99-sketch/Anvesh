const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL || 'http://10.214.197.1:3000'
).replace(/\/+$/, '');

export const DEFAULT_READINGS_LIMIT = 100;
export const DEFAULT_ALERTS_LIMIT = 50;

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new ApiError('The backend returned an invalid response.', response.status);
  }
}

export async function fetchLatestReading(signal) {
  const response = await fetch(`${API_BASE_URL}/api/gas/latest`, { signal });

  if (response.status === 404) {
    return null;
  }

  const payload = await readJson(response);
  if (!response.ok) {
    throw new ApiError(
      payload.message || `Latest reading request failed (HTTP ${response.status}).`,
      response.status,
    );
  }

  const reading = payload.reading;
  if (
    payload.status !== 'success' ||
    !reading ||
    typeof reading.gasValue !== 'number' ||
    typeof reading.gasStatus !== 'string' ||
    typeof reading.buzzerStatus !== 'boolean'
  ) {
    throw new ApiError('The latest reading response has an unexpected shape.', response.status);
  }

  return reading;
}

export async function fetchReadings(signal, limit = DEFAULT_READINGS_LIMIT) {
  const url = `${API_BASE_URL}/api/gas/readings?limit=${encodeURIComponent(limit)}`;
  const response = await fetch(url, { signal });
  const payload = await readJson(response);

  if (!response.ok) {
    throw new ApiError(
      payload.message || `History request failed (HTTP ${response.status}).`,
      response.status,
    );
  }

  if (
    payload.status !== 'success' ||
    !payload.readings ||
    typeof payload.readings !== 'object' ||
    Array.isArray(payload.readings)
  ) {
    throw new ApiError('The readings response has an unexpected shape.', response.status);
  }

  return Object.entries(payload.readings)
    .map(([id, reading]) => ({ id, ...reading }))
    .filter(
      (reading) =>
        typeof reading.gasValue === 'number' &&
        typeof reading.gasStatus === 'string' &&
        typeof reading.buzzerStatus === 'boolean',
    )
    .sort((left, right) => (left.timestamp || 0) - (right.timestamp || 0));
}

export async function fetchAlerts(signal, limit = DEFAULT_ALERTS_LIMIT) {
  const url = `${API_BASE_URL}/api/gas/alerts?limit=${encodeURIComponent(limit)}`;
  const response = await fetch(url, { signal });
  const payload = await readJson(response);

  if (!response.ok) {
    throw new ApiError(
      payload.message || `Alert history request failed (HTTP ${response.status}).`,
      response.status,
    );
  }

  if (
    payload.status !== 'success' ||
    !payload.alerts ||
    typeof payload.alerts !== 'object' ||
    Array.isArray(payload.alerts)
  ) {
    throw new ApiError('The alerts response has an unexpected shape.', response.status);
  }

  return Object.entries(payload.alerts)
    .map(([id, alert]) => ({ id, ...alert }))
    .filter(
      (alert) =>
        alert &&
        typeof alert.type === 'string' &&
        typeof alert.gasValue === 'number',
    )
    .sort((left, right) => (right.timestamp || 0) - (left.timestamp || 0));
}
