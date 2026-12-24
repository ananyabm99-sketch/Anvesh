const {
  checkFirebaseConnection,
} = require('../services/firebaseHealthService');

function getHealth(_req, res) {
  res.status(200).json({ status: 'ok' });
}

async function getFirebaseHealth(_req, res) {
  try {
    await checkFirebaseConnection();
    res.status(200).json({
      status: 'ok',
      firebase: 'connected',
    });
  } catch {
    res.status(503).json({
      status: 'error',
      firebase: 'unavailable',
      message: 'Could not communicate with Firebase Realtime Database.',
    });
  }
}

module.exports = { getHealth, getFirebaseHealth };
