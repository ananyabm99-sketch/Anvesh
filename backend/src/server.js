const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('./config/firebaseAdmin');

const app = require('./app');
const { getLatestGasReading } = require('./services/gasReadingService');
const { hydrateAlertState } = require('./services/telegramService');

const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`MQ-2 Gas Guard backend listening on port ${PORT}`);

  // Restore active alert state from the latest reading so a backend restart
  // during an ongoing leak does not emit a duplicate Telegram alert.
  void getLatestGasReading()
    .then((latest) => {
      if (latest) {
        hydrateAlertState(latest);
      }
    })
    .catch(() => {
      console.warn('Could not hydrate alert state from Firebase on startup.');
    });
});
