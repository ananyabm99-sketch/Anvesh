const { ServerValue } = require('firebase-admin/database');
const { database } = require('../config/firebaseAdmin');

const DEFAULT_READINGS_LIMIT = 100;
const MAX_READINGS_LIMIT = 500;
const DEFAULT_ALERTS_LIMIT = 50;
const MAX_ALERTS_LIMIT = 200;

function normalizeLimit(limit, fallback, max) {
  const parsed = Number.parseInt(limit, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, max);
}

async function saveGasReading(reading, alertEvent = null, alertKey = null) {
  const readingsRef = database.ref('gasGuard/readings');
  const id = readingsRef.push().key;

  if (!id) {
    throw new Error('Firebase did not provide a reading key.');
  }

  const storedReading = {
    ...reading,
    timestamp: ServerValue.TIMESTAMP,
  };
  const updates = {
    'gasGuard/latest': storedReading,
  };
  updates[`gasGuard/readings/${id}`] = storedReading;

  let resolvedAlertId = null;
  if (alertEvent) {
    resolvedAlertId = alertKey || database.ref('gasGuard/alerts').push().key;
    if (!resolvedAlertId) {
      throw new Error('Firebase did not provide an alert event key.');
    }
    updates[`gasGuard/alerts/${resolvedAlertId}`] = {
      ...alertEvent,
      readingId: id,
      timestamp: ServerValue.TIMESTAMP,
    };
  }

  // Single atomic multi-path update: either reading + latest + alert event
  // ALL persist together, or the entire write fails so the ESP32 can retry.
  await database.ref().update(updates);

  return { id, alertId: resolvedAlertId };
}

async function saveAlertEvent(event) {
  const alertsRef = database.ref('gasGuard/alerts');
  const id = alertsRef.push().key;

  if (!id) {
    throw new Error('Firebase did not provide an alert event key.');
  }

  const storedEvent = {
    ...event,
    timestamp: ServerValue.TIMESTAMP,
  };

  await alertsRef.child(id).set(storedEvent);
  return id;
}

async function getLatestGasReading() {
  const snapshot = await database.ref('gasGuard/latest').get();
  return snapshot.exists() ? snapshot.val() : null;
}

async function getGasReadings(limit = DEFAULT_READINGS_LIMIT) {
  const safeLimit = normalizeLimit(
    limit,
    DEFAULT_READINGS_LIMIT,
    MAX_READINGS_LIMIT,
  );
  const snapshot = await database
    .ref('gasGuard/readings')
    .orderByChild('timestamp')
    .limitToLast(safeLimit)
    .get();
  return snapshot.exists() ? snapshot.val() : {};
}

async function getAlertEvents(limit = DEFAULT_ALERTS_LIMIT) {
  const safeLimit = normalizeLimit(
    limit,
    DEFAULT_ALERTS_LIMIT,
    MAX_ALERTS_LIMIT,
  );
  const snapshot = await database
    .ref('gasGuard/alerts')
    .orderByChild('timestamp')
    .limitToLast(safeLimit)
    .get();
  return snapshot.exists() ? snapshot.val() : {};
}

module.exports = {
  DEFAULT_ALERTS_LIMIT,
  DEFAULT_READINGS_LIMIT,
  getAlertEvents,
  getGasReadings,
  getLatestGasReading,
  saveAlertEvent,
  saveGasReading,
};
