const express = require('express');
const {
  getFirebaseHealth,
  getHealth,
} = require('../controllers/healthController');

const router = express.Router();

router.get('/health', getHealth);
router.get('/health/firebase', getFirebaseHealth);

module.exports = router;
