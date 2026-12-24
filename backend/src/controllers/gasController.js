const {
  getAlertEvents,
  getGasReadings,
  getLatestGasReading,
  saveGasReading,
} = require('../services/gasReadingService');

const {
  evaluateAlertTransition,
  flushNotificationQueue,
  recordProcessedEventKey,
  restoreAlertState,
  sendTransitionNotification,
  snapshotAlertState,
} = require('../services/telegramService');

function buildAlertEventPayload(reading, evaluation) {
  const payload = {
    type: evaluation.transition,
    sensor: reading.sensor,
    gasValue: reading.gasValue,
    gasStatus: reading.gasStatus,
    buzzerStatus: reading.buzzerStatus,
  };

  const optionalKeys = [
    'rawValue',
    'detectionState',
    'baseline',
    'delta',
    'deltaPercent',
    'noiseFloor',
    'triggerThreshold',
    'recoveryThreshold',
    'baselineLocked',
    'bootId',
    'eventSeq',
    'uptimeMs',
  ];

  for (const key of optionalKeys) {
    if (reading[key] !== undefined) {
      payload[key] = reading[key];
    }
  }

  if (evaluation.transition === 'RECOVERY' && evaluation.context) {
    if (Number.isFinite(evaluation.context.durationMs)) {
      payload.durationMs = evaluation.context.durationMs;
    }
    if (evaluation.context.durationSource) {
      payload.durationSource = evaluation.context.durationSource;
    }
    if (Number.isFinite(evaluation.context.peakGasValue)) {
      payload.peakGasValue = evaluation.context.peakGasValue;
    }
    if (Number.isFinite(evaluation.context.peakDelta)) {
      payload.peakDelta = evaluation.context.peakDelta;
    }
  }

  return payload;
}

async function createGasReading(req, res) {
  const reading = req.validatedGasReading;
  const previousState = snapshotAlertState();
  const evaluation = evaluateAlertTransition(reading);

  const alertEventPayload = evaluation.transition
    ? buildAlertEventPayload(reading, evaluation)
    : null;

  try {
    const { id, alertId } = await saveGasReading(
      reading,
      alertEventPayload,
      evaluation.eventKey,
    );

    if (evaluation.transition && evaluation.eventKey) {
      recordProcessedEventKey(evaluation.eventKey);
    }

    if (evaluation.shouldSendTelegram) {
      void sendTransitionNotification(reading, evaluation).catch((error) => {
        console.error(
          'Unexpected error while handling Telegram gas notification:',
          error,
        );
      });
    } else {
      void flushNotificationQueue().catch(() => {});
    }

    res.status(201).json({
      status: 'success',
      message: 'Gas reading stored.',
      id,
      alertEvent: evaluation.transition || null,
      alertId: alertId || null,
      duplicate: Boolean(evaluation.duplicateEvent),
    });
  } catch (error) {
    if (evaluation.transition) {
      restoreAlertState(previousState);
    }

    console.error('GAS READING SAVE ERROR:', error);

    res.status(503).json({
      status: 'error',
      message:
        'Unable to store gas reading and alert event in Firebase Realtime Database.',
    });
  }
}

async function getLatestGasReadingHandler(_req, res) {
  try {
    const reading = await getLatestGasReading();

    if (reading === null) {
      return res.status(404).json({
        status: 'error',
        message: 'No gas reading is available yet.',
      });
    }

    res.status(200).json({
      status: 'success',
      reading,
    });
  } catch (error) {
    console.error('LATEST GAS READING ERROR:', error);

    res.status(503).json({
      status: 'error',
      message: 'Unable to retrieve the latest gas reading from Firebase.',
    });
  }
}

async function getGasReadingsHandler(req, res) {
  try {
    const readings = await getGasReadings(req.query.limit);

    res.status(200).json({
      status: 'success',
      readings,
    });
  } catch (error) {
    console.error('GAS READINGS FIREBASE ERROR:', error);

    res.status(503).json({
      status: 'error',
      message: error.message || 'Unable to retrieve gas readings.',
    });
  }
}

async function getAlertEventsHandler(req, res) {
  try {
    const alerts = await getAlertEvents(req.query.limit);

    res.status(200).json({
      status: 'success',
      alerts,
    });
  } catch (error) {
    console.error('GAS ALERT EVENTS ERROR:', error);

    res.status(503).json({
      status: 'error',
      message: 'Unable to retrieve gas alert events from Firebase.',
    });
  }
}

module.exports = {
  createGasReading,
  getAlertEventsHandler,
  getGasReadingsHandler,
  getLatestGasReadingHandler,
};
