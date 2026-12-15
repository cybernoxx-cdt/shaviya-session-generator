'use strict';

// Admin panel API for the SHAVIYA session generator.
//
// Lets the owner see the paired WhatsApp numbers (their <number>.json
// files on Mega) and turn individual bot sessions on/off, without
// turning the global Mega auto-start off (which would stop every
// session). Per-session state lives in the same MongoDB `settings`
// collection the Zero MD bot uses:
//   sessionEnabled:<digits>  boolean, missing = enabled (default on)
//   megaAutoStart            boolean, missing = off
// The bot's Mega discovery skips a number whose sessionEnabled key is
// explicitly false.
//
// Auth: the X-Admin-Password header must equal ADMIN_PASSWORD, or
// CLEANUP_SECRET when ADMIN_PASSWORD is not set. When neither is set
// the admin API is disabled (503). The password is never logged or
// echoed back. MongoDB is connected lazily on the first admin request
// (never at require time) so a missing MONGODB_URI never breaks the
// pairing routes — admin calls just answer 503.

const crypto = require('node:crypto');
const express = require('express');
const pino = require('pino');
const { listSessionFiles, deleteByName } = require('./mega');

const router = express.Router();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const NUMBER_RE = /^[1-9]\d{7,14}$/;
const SETTINGS_COLLECTION = 'settings';

let mongoClient = null;
let settingsCollection = null;

// The admin secret: ADMIN_PASSWORD first, CLEANUP_SECRET as fallback
// (the same secret the DELETE /code/:number endpoint uses). Read fresh
// on every request so a Railway redeploy picks it up without a restart.
function adminSecret() {
  return (process.env.ADMIN_PASSWORD || process.env.CLEANUP_SECRET || '').trim();
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function requireAdmin(req, res, next) {
  const configured = adminSecret();
  if (!configured) {
    return res.status(503).json({
      error: 'Admin panel is disabled: set ADMIN_PASSWORD (or CLEANUP_SECRET) on Railway.'
    });
  }
  const provided = String(req.headers['x-admin-password'] || '');
  if (!provided || !constantTimeEqual(provided, configured)) {
    return res.status(401).json({ error: 'Wrong or missing admin password.' });
  }
  return next();
}

// Lazy MongoDB connection: reused across requests, never opened at
// require time. Throws an error with code 'MONGO_UNAVAILABLE' when
// MONGODB_URI is missing, the driver is not installed, or the
// connection fails — callers answer 503 for that.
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

function mongoUnavailable(res, error) {
  logger.warn({ error: error.message }, 'Admin request without MongoDB');
  // Tell the owner the REAL reason instead of one generic message: a
  // missing URI, a missing driver, and a failed connection are three
  // different fixes. Never echo the URI or password back.
  const message = String(error?.message || '');
  if (message.includes('MONGODB_URI is not set')) {
    return res.status(503).json({
      error: 'Admin panel needs MONGODB_URI set on Railway (the same MongoDB URI as the bot).'
    });
  }
  if (message.includes('mongodb package is not installed')) {
    return res.status(503).json({
      error: 'The mongodb package is not installed on Railway. Redeploy the pair site so npm install runs.'
    });
  }
  const safeDetail = message
    .replace(/mongodb(\+srv)?:\/\/[^@\s]*@/gi, 'mongodb$1://***@')
    .replace(/mongodb(\+srv)?:\/\/\S+/gi, 'mongodb$1://***')
    .slice(0, 200);
  return res.status(503).json({
    error: 'Could not connect to MongoDB. Check the MONGODB_URI value, the database password, that the cluster is resumed (not paused), and that Atlas Network Access allows Railway. Detail: ' + (safeDetail || 'connection failed.')
  });
}

function cleanNumber(value) {
  return String(value || '').replace(/\D/g, '');
}

async function readSettings(collection, keys) {
  const docs = await collection.find({ key: { $in: keys } }).toArray();
  const byKey = new Map();
  for (const doc of docs) byKey.set(doc.key, doc.value);
  return byKey;
}

// GET /admin/api/sessions — paired numbers with their on/off state.
router.get('/api/sessions', requireAdmin, async (req, res) => {
  let collection;
  try {
    collection = await getSettingsCollection();
  } catch (error) {
    return mongoUnavailable(res, error);
  }
  let files;
  try {
    files = await listSessionFiles();
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin session list: Mega listing failed');
    return res.status(500).json({ error: 'Could not list Mega session files.' });
  }
  try {
    const keys = files.map(f => 'sessionEnabled:' + f.number);
    keys.push('megaAutoStart');
    const values = await readSettings(collection, keys);
    const sessions = files.map(f => ({
      number: f.number,
      fileName: f.name,
      uploadedAt: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : null,
      enabled: values.get('sessionEnabled:' + f.number) !== false
    }));
    return res.status(200).json({
      sessions,
      megaAutoStart: values.get('megaAutoStart') === true,
      mongoOk: true
    });
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin session list: settings read failed');
    return res.status(500).json({ error: 'Could not read session settings.' });
  }
});

// POST /admin/api/sessions/:number/enabled { enabled: boolean }
router.post('/api/sessions/:number/enabled', requireAdmin, async (req, res) => {
  const number = cleanNumber(req.params.number);
  if (!NUMBER_RE.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: '"enabled" must be true or false.' });
  }
  let collection;
  try {
    collection = await getSettingsCollection();
  } catch (error) {
    return mongoUnavailable(res, error);
  }
  try {
    await collection.updateOne(
      { key: 'sessionEnabled:' + number },
      { $set: { key: 'sessionEnabled:' + number, value: req.body.enabled } },
      { upsert: true }
    );
    logger.info({ number, enabled: req.body.enabled }, 'Admin set session enabled');
    return res.status(200).json({ number, enabled: req.body.enabled });
  } catch (error) {
    logger.warn({ number, error: error.message }, 'Admin set session enabled failed');
    return res.status(500).json({ error: 'Could not save the session setting.' });
  }
});

// POST /admin/api/mega-autostart { enabled: boolean }
router.post('/api/mega-autostart', requireAdmin, async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: '"enabled" must be true or false.' });
  }
  let collection;
  try {
    collection = await getSettingsCollection();
  } catch (error) {
    return mongoUnavailable(res, error);
  }
  try {
    await collection.updateOne(
      { key: 'megaAutoStart' },
      { $set: { key: 'megaAutoStart', value: req.body.enabled } },
      { upsert: true }
    );
    logger.info({ megaAutoStart: req.body.enabled }, 'Admin set Mega auto-start');
    return res.status(200).json({ megaAutoStart: req.body.enabled });
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin set Mega auto-start failed');
    return res.status(500).json({ error: 'Could not save the auto-start setting.' });
  }
});

// DELETE /admin/api/sessions/:number — delete the Mega file and drop
// its sessionEnabled setting, so a future re-pair starts enabled.
router.delete('/api/sessions/:number', requireAdmin, async (req, res) => {
  const number = cleanNumber(req.params.number);
  if (!NUMBER_RE.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }
  let deleted = false;
  try {
    deleted = (await deleteByName(number + '.json')) > 0;
  } catch (error) {
    logger.warn({ number, error: error.message }, 'Admin delete: Mega delete failed');
    return res.status(500).json({ deleted: false, number, error: 'Mega delete failed.' });
  }
  try {
    const collection = await getSettingsCollection();
    await collection.deleteOne({ key: 'sessionEnabled:' + number });
  } catch (error) {
    // The Mega file is already gone; a stale setting only means the
    // number would stay disabled if re-paired, so log and continue.
    logger.warn({ number, error: error.message }, 'Admin delete: settings cleanup failed');
  }
  logger.info({ number, deleted }, 'Admin deleted session');
  return res.status(200).json({ deleted, number });
});

module.exports = router;
