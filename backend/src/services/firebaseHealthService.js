const { database } = require('../config/firebaseAdmin');

async function checkFirebaseConnection() {
  await database.ref('__backend_health_check__').get();
}

module.exports = { checkFirebaseConnection };
