const path = require('node:path');
const { cert, initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');

const databaseURL = process.env.FIREBASE_DATABASE_URL;

if (!databaseURL) {
  throw new Error('FIREBASE_DATABASE_URL must be set in backend/.env');
}

const serviceAccountPath = path.resolve(
  __dirname,
  '../../secrets/firebase-service-account.json',
);
const serviceAccount = require(serviceAccountPath);

const firebaseApp = initializeApp({
  credential: cert(serviceAccount),
  databaseURL,
});

const database = getDatabase(firebaseApp);

module.exports = { database, firebaseApp };
