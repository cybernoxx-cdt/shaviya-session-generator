'use strict';

// Shared lazy MongoDB settings store for the SHAVIYA session generator.
//
// The Zero MD bot and this site share one MongoDB `settings` collection:
//   sessionEnabled:<digits>  boolean, missing = enabled (default on)
//   sessionAlive:<digits>    number, Date.now() ms of the last heartbeat
//                            the bot writes every 60s while a session
//                            is connected
//   megaAutoStart            boolean, missing = off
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

// Set a session's enabled flag (upsert). Throws on MongoDB failure —
// the caller decides how to report it.
async function setSessionEnabled(number, enabled) {
  const collection = await getSettingsCollection();
  await collection.updateOne(
    { key: 'sessionEnabled:' + number },
    { $set: { key: 'sessionEnabled:' + number, value: enabled } },
    { upsert: true }
  );
}

// Clear a session's enabled flag (delete the key) so the number starts
// enabled again — used when a number is re-paired, because a panel
// delete sets the flag to false. Never throws: every error is logged
// and swallowed, so this can never break pairing.
async function clearSessionEnabled(number) {
  try {
    const collection = await getSettingsCollection();
    await collection.deleteOne({ key: 'sessionEnabled:' + number });
    logger.info({ number }, 'Cleared sessionEnabled flag on re-pair');
    return true;
  } catch (error) {
    logger.warn({ number, error: error.message }, 'Could not clear sessionEnabled flag on re-pair; pairing continues');
    return false;
  }
}

module.exports = { getSettingsCollection, setSessionEnabled, clearSessionEnabled };
