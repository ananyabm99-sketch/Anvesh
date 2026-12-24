const VALID_GAS_STATUSES = new Set(['NORMAL', 'LEAKAGE DETECTED']);
const VALID_DETECTION_STATES = new Set([
  'WARMING_UP',
  'CALIBRATING',
  'CALIBRATION_ERROR',
  'NORMAL',
  'SUSPECTED',
  'LEAKAGE_DETECTED',
  'RECOVERING',
]);
const VALID_EVENT_TYPES = new Set(['NONE', 'ALERT_START', 'RECOVERY']);
const MAX_UINT32 = 4294967295;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateOptionalNumber(body, field, errors, min, max) {
  if (body[field] === undefined) {
    return undefined;
  }

  if (!isFiniteNumber(body[field])) {
    errors.push(`${field} must be a finite number.`);
    return undefined;
  }

  if (min !== undefined && body[field] < min) {
    errors.push(`${field} must be >= ${min}.`);
    return undefined;
  }

  if (max !== undefined && body[field] > max) {
    errors.push(`${field} must be <= ${max}.`);
    return undefined;
  }

  return body[field];
}

function validateOptionalInteger(body, field, errors, min, max) {
  if (body[field] === undefined) {
    return undefined;
  }

  if (
    !isFiniteNumber(body[field]) ||
    !Number.isInteger(body[field])
  ) {
    errors.push(`${field} must be an integer.`);
    return undefined;
  }

  if (min !== undefined && body[field] < min) {
    errors.push(`${field} must be >= ${min}.`);
    return undefined;
  }

  if (max !== undefined && body[field] > max) {
    errors.push(`${field} must be <= ${max}.`);
    return undefined;
  }

  return body[field];
}

function validateOptionalBoolean(body, field, errors) {
  if (body[field] === undefined) {
    return undefined;
  }

  if (typeof body[field] !== 'boolean') {
    errors.push(`${field} must be a boolean.`);
    return undefined;
  }

  return body[field];
}

function validateGasReading(req, res, next) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const errors = [];

  if (body.sensor !== 'MQ-2') {
    errors.push('sensor must be "MQ-2".');
  }

  if (
    !isFiniteNumber(body.gasValue) ||
    body.gasValue < 0 ||
    body.gasValue > 4095
  ) {
    errors.push('gasValue must be a number between 0 and 4095.');
  }

  if (!VALID_GAS_STATUSES.has(body.gasStatus)) {
    errors.push('gasStatus must be "NORMAL" or "LEAKAGE DETECTED".');
  }

  if (typeof body.buzzerStatus !== 'boolean') {
    errors.push('buzzerStatus must be a boolean.');
  }

  const rawValue = validateOptionalNumber(body, 'rawValue', errors, 0, 4095);
  const baseline = validateOptionalNumber(body, 'baseline', errors, 0, 4095);
  const delta = validateOptionalNumber(body, 'delta', errors, -4095, 4095);
  const deltaPercent = validateOptionalNumber(body, 'deltaPercent', errors);
  const noiseFloor = validateOptionalNumber(body, 'noiseFloor', errors, 0, 4095);
  const triggerThreshold = validateOptionalNumber(
    body,
    'triggerThreshold',
    errors,
    0,
    4095,
  );
  const recoveryThreshold = validateOptionalNumber(
    body,
    'recoveryThreshold',
    errors,
    0,
    4095,
  );

  const baselineCalibrated = validateOptionalBoolean(
    body,
    'baselineCalibrated',
    errors,
  );
  const baselineLocked = validateOptionalBoolean(body, 'baselineLocked', errors);
  const warmupComplete = validateOptionalBoolean(body, 'warmupComplete', errors);

  const bootId = validateOptionalInteger(body, 'bootId', errors, 0, MAX_UINT32);
  const eventSeq = validateOptionalInteger(body, 'eventSeq', errors, 0, MAX_UINT32);
  const uptimeMs = validateOptionalInteger(body, 'uptimeMs', errors, 0, MAX_UINT32);
  const eventDurationMs = validateOptionalInteger(
    body,
    'eventDurationMs',
    errors,
    0,
    MAX_UINT32,
  );

  if (
    body.detectionState !== undefined &&
    !VALID_DETECTION_STATES.has(body.detectionState)
  ) {
    errors.push(
      'detectionState must be one of WARMING_UP, CALIBRATING, CALIBRATION_ERROR, NORMAL, SUSPECTED, LEAKAGE_DETECTED, or RECOVERING.',
    );
  }

  if (body.eventType !== undefined && !VALID_EVENT_TYPES.has(body.eventType)) {
    errors.push('eventType must be one of NONE, ALERT_START, or RECOVERY.');
  }

  if (errors.length > 0) {
    return res.status(400).json({
      status: 'error',
      message: 'Invalid gas reading.',
      errors,
    });
  }

  const validated = {
    sensor: body.sensor,
    gasValue: body.gasValue,
    gasStatus: body.gasStatus,
    buzzerStatus: body.buzzerStatus,
  };

  // Attach optional adaptive telemetry fields only when provided so Firebase
  // never receives undefined properties and legacy 4-field payloads keep working.
  const optionalFields = {
    rawValue,
    detectionState: body.detectionState,
    baseline,
    delta,
    deltaPercent,
    noiseFloor,
    triggerThreshold,
    recoveryThreshold,
    baselineCalibrated,
    baselineLocked,
    warmupComplete,
    eventType: body.eventType,
    bootId,
    eventSeq,
    uptimeMs,
    eventDurationMs,
  };

  for (const [key, value] of Object.entries(optionalFields)) {
    if (value !== undefined) {
      validated[key] = value;
    }
  }

  req.validatedGasReading = validated;
  next();
}

module.exports = validateGasReading;
