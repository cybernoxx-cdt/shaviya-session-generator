'use strict';

// Shared lazy MongoDB settings store for the SHAVIYA session generator.
//
// The Zero MD bot and this site share one MongoDB `settings` collection.
// The only key the admin panel reads now is:
//   sessionAlive:<digits>    number, Date.now() ms of the last heartbeat
//                            the bot writes every 60s while a session
//                            is connected (used for the Active status)
//
// The connection is opened lazily on first use and reused, so a missing
// MONGODB_URI never breaks the pairing routes. Errors carry code
// 'MONGO_UNAVAILABLE' when the URI is missing, the driver is not
// installed, or the connection fails — callers answer 503 for that.

const pino = require('pino');

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const SETTINGS_COLLECTION = 'settings';

let mongoClient = null;
let settingsCollection = null;

// Lazy MongoDB connection: reused across requests, never opened at
// require time. Throws an error with code 'MONGO_UNAVAILABLE' when
// MONGODB_URI is missing, the driver is not installed, or the
// connection fails.
async function getSettingsCollection() {
  if (settingsCollection) return settingsCollection;
  const uri = (process.env.MONGODB_URI || '').trim();
  if (!uri) {
    const error = new Error('MONGODB_URI is not set.');
    error.code = 'MONGO_UNAVAILABLE';
    throw error;
  }
  let MongoClient;
  try {
    ({ MongoClient } = require('mongodb'));
  } catch (error) {
    const missing = new Error('The mongodb package is not installed.');
    missing.code = 'MONGO_UNAVAILABLE';
    throw missing;
  }
  try {
    mongoClient = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
    await mongoClient.connect();
    settingsCollection = mongoClient.db().collection(SETTINGS_COLLECTION);
    return settingsCollection;
  } catch (error) {
    try { await mongoClient?.close(); } catch (_) {}
    mongoClient = null;
    settingsCollection = null;
    const unavailable = new Error('Could not connect to MongoDB: ' + error.message);
    unavailable.code = 'MONGO_UNAVAILABLE';
    throw unavailable;
  }
}

module.exports = { getSettingsCollection };
