'use strict';

// MongoDB session store for the SHAVIYA session generator.
//
// New pairings save their credentials here instead of Mega. One document
// per WhatsApp number; re-pairing overwrites it with a fresh random token,
// so the old session ID stops working. The bot reads the document by
// token (see ZeroMD-v1 session.js, `mongo&<token>`).
//
// The connection is opened lazily on first use and reused, so a missing
// MONGODB_URI never breaks the pairing routes. Errors carry code
// 'MONGO_UNAVAILABLE' when the URI is missing, the driver is not
// installed, or the connection fails — callers answer 503 for that.

const crypto = require('node:crypto');
const pino = require('pino');

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const COLLECTION = 'pair_sessions';

let mongoClient = null;
let pairSessionsCollection = null;

// Lazy MongoDB connection: reused across requests, never opened at
// require time. Throws an error with code 'MONGO_UNAVAILABLE' when
// MONGODB_URI is missing, the driver is not installed, or the
// connection fails.
async function getPairSessionsCollection() {
  if (pairSessionsCollection) return pairSessionsCollection;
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
    pairSessionsCollection = mongoClient.db().collection(COLLECTION);
    return pairSessionsCollection;
  } catch (error) {
    try { await mongoClient?.close(); } catch (_) {}
    mongoClient = null;
    pairSessionsCollection = null;
    const unavailable = new Error('Could not connect to MongoDB: ' + error.message);
    unavailable.code = 'MONGO_UNAVAILABLE';
    throw unavailable;
  }
}

function newToken() {
  // 24 random bytes -> 32 base64url chars, no padding, no '='.
  return crypto.randomBytes(24).toString('base64url');
}

function isValidCreds(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.noiseKey &&
    value.signedIdentityKey
  );
}

// Save (or replace) the session for a number. Returns the token; the
// session ID the user receives is `mongo&<token>`. `overrides.collection`
// injects a collection (used by tests, so no real MongoDB is needed).
async function saveSession(number, creds, overrides = {}) {
  const cleanNumber = String(number || '').replace(/\D/g, '');
  if (!cleanNumber) throw new Error('A phone number is required to save a session.');
  if (!isValidCreds(creds)) throw new Error('The generated credentials are incomplete or invalid.');
  const collection = overrides.collection || await getPairSessionsCollection();
  const token = newToken();
  const now = new Date();
  await collection.updateOne(
    { number: cleanNumber },
    {
      $set: { token, number: cleanNumber, creds, updatedAt: now },
      $setOnInsert: { createdAt: now }
    },
    { upsert: true }
  );
  logger.info({ number: cleanNumber }, 'Session saved to MongoDB');
  return token;
}

async function getSessionByToken(token, overrides = {}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return null;
  const collection = overrides.collection || await getPairSessionsCollection();
  return collection.findOne({ token: cleanToken });
}

async function deleteSessionByNumber(number, overrides = {}) {
  const cleanNumber = String(number || '').replace(/\D/g, '');
  if (!cleanNumber) return 0;
  const collection = overrides.collection || await getPairSessionsCollection();
  const result = await collection.deleteOne({ number: cleanNumber });
  return result.deletedCount || 0;
}

module.exports = {
  saveSession,
  getSessionByToken,
  deleteSessionByNumber,
  getPairSessionsCollection,
  COLLECTION
};
