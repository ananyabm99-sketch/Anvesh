const express = require('express');
const {
  createGasReading,
  getAlertEventsHandler,
  getGasReadingsHandler,
  getLatestGasReadingHandler,
} = require('../controllers/gasController');
const validateGasReading = require('../middleware/validateGasReading');

const router = express.Router();

router.post('/api/gas/readings', validateGasReading, createGasReading);
router.get('/api/gas/latest', getLatestGasReadingHandler);
router.get('/api/gas/readings', getGasReadingsHandler);
router.get('/api/gas/alerts', getAlertEventsHandler);

module.exports = router;
