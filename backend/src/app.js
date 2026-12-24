const cors = require('cors');
const express = require('express');
const apiErrorHandler = require('./middleware/apiErrorHandler');
const gasRoutes = require('./routes/gasRoutes');
const healthRoutes = require('./routes/healthRoutes');

const app = express();

app.use(cors());
app.use(express.json());
app.use(healthRoutes);
app.use(gasRoutes);
app.use(apiErrorHandler);

module.exports = app;
