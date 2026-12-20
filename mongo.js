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
// installed, or the connection fails — callers fail fast with 503 for
// that (pair.js checks the store before creating a pairing socket, so
// a pairing never succeeds on WhatsApp and then fails to save).
//
// The MongoClient is shared: settings-store.js reuses this module's
// client instead of opening a second connection pool to the same
// cluster. getMongoClient() is the single place a connection is made.

const crypto = require('node:crypto');
const pino = require('pino');

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const COLLECTION = 'pair_sessions';

let mongoClient = null;
let pairSessionsCollection = null;
let indexesEnsured = false;

// Lazy MongoDB connection: reused across requests, never opened at
// require time. Throws an error with code 'MONGO_UNAVAILABLE' when
// MONGODB_URI is missing, the driver is not installed, or the
// connection fails.
async function getMongoClient() {
  if (mongoClient) return mongoClient;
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
    return mongoClient;
  } catch (error) {
    try { await mongoClient?.close(); } catch (_) {}
    mongoClient = null;
    const unavailable = new Error('Could not connect to MongoDB: ' + error.message);
    unavailable.code = 'MONGO_UNAVAILABLE';
    throw unavailable;
  }
}

// Unique indexes keep the "one document per number, one token per
// session" promise true even if a document was ever written under a
// different key form. A failure here (e.g. pre-existing duplicates)
// must never break pairing: log it and carry on without the index.
async function ensureIndexes(collection) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  for (const spec of [{ number: 1 }, { token: 1 }]) {
    try {
      await collection.createIndex(spec, { unique: true });
    } catch (error) {
      logger.warn({ error: error.message, index: spec }, 'Could not create pair_sessions index; continuing without it');
    }
  }
}

async function getPairSessionsCollection() {
  if (pairSessionsCollection) return pairSessionsCollection;
  const client = await getMongoClient();
  pairSessionsCollection = client.db().collection(COLLECTION);
  await ensureIndexes(pairSessionsCollection);
  return pairSessionsCollection;
}

function newToken() {
  // 24 random bytes -> 32 base64url chars, no padding, no '='.
  return crypto.randomBytes(24).toString('base64url');
}

// A saved session must be one the bot can actually start. The bot's
// session.js refuses creds with `registered === false`, so a document
// saved from unregistered creds would mint a session ID that can never
// connect — the exact "paired but the bot never works" failure. Require
// the registration flag and the account identity (`me.id`) as well as
// the two keys, and say which piece is missing.
function isValidCreds(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.noiseKey &&
    value.signedIdentityKey &&
    value.registered === true &&
    value.me &&
    typeof value.me.id === 'string' &&
    value.me.id.length > 0
  );
}

function credsProblem(value) {
  if (!value || typeof value !== 'object') return 'credentials are missing';
  if (!value.noiseKey || !value.signedIdentityKey) return 'credentials are missing their keys';
  if (value.registered !== true) return 'the WhatsApp link did not finish registering yet';
  if (!value.me || typeof value.me.id !== 'string' || !value.me.id.length) return 'the linked account could not be identified';
  return null;
}

// Save (or replace) the session for a number. Returns the token; the
// session ID the user receives is `mongo&<token>`. `overrides.collection`
// injects a collection (used by tests, so no real MongoDB is needed).
async function saveSession(number, creds, overrides = {}) {
  const cleanNumber = String(number || '').replace(/\D/g, '');
  if (!cleanNumber) throw new Error('A phone number is required to save a session.');
  const problem = credsProblem(creds);
  if (problem) throw new Error('The generated credentials are incomplete or invalid: ' + problem + '.');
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

// The stored session for a number, if one exists — without the
// credentials or the token (callers only need to know it exists and
// when it was last refreshed, e.g. to warn before a re-pair kills it).
async function getSessionByNumber(number, overrides = {}) {
  const cleanNumber = String(number || '').replace(/\D/g, '');
  if (!cleanNumber) return null;
  const collection = overrides.collection || await getPairSessionsCollection();
  const doc = await collection.findOne(
    { number: cleanNumber },
    { projection: { number: 1, createdAt: 1, updatedAt: 1 } }
  );
  return doc || null;
}

// Every stored session, without credentials or tokens (admin panel).
async function listSessions(overrides = {}) {
  const collection = overrides.collection || await getPairSessionsCollection();
  const docs = await collection.find(
    {},
    { projection: { number: 1, createdAt: 1, updatedAt: 1 } }
  ).toArray();
  return docs
    .filter(d => d && typeof d.number === 'string' && d.number.length > 0)
    .sort((a, b) => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0));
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
  getSessionByNumber,
  listSessions,
  deleteSessionByNumber,
  getPairSessionsCollection,
  getMongoClient,
  COLLECTION
};
