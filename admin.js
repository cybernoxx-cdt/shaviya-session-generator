'use strict';

// Admin panel API for the SHAVIYA session generator.
//
// Lets the owner see the paired WhatsApp numbers (their <number>.json
// files on Mega) and which ones are still logged in. The panel shows
// non-logout sessions: a session counts as Active when the bot has
// written a `sessionAlive:<digits>` heartbeat within the last 5
// minutes (the bot writes one every 60s while a session is
// connected). Delete only removes the Mega session file — it does
// not stop a bot session already running from a GitHub secret; the
// bot no longer starts sessions from Mega, so there is no auto-start
// or per-session on/off switch any more.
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
const { getSettingsCollection } = require('./settings-store');

const router = express.Router();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const NUMBER_RE = /^[1-9]\d{7,14}$/;
// A session counts as active when the bot's heartbeat is within the
// last 5 minutes.
const HEARTBEAT_WINDOW_MS = 300000;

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

// Lazy MongoDB connection lives in settings-store.js (shared with the
// pairing flow); callers answer 503 for MONGO_UNAVAILABLE.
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

// GET /admin/api/sessions — paired numbers with their non-logout state.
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
    const keys = [];
    // Heartbeats the bot writes every 60s while a session is connected.
    files.forEach(f => keys.push('sessionAlive:' + f.number));
    const values = await readSettings(collection, keys);
    const now = Date.now();
    const sessions = files.map(f => {
      const heartbeat = Number(values.get('sessionAlive:' + f.number));
      const hasHeartbeat = Number.isFinite(heartbeat) && heartbeat > 0;
      // Active = heartbeat within the last 5 minutes. A heartbeat a
      // little in the future (clock skew) still counts as active.
      const active = hasHeartbeat && (now - heartbeat) <= HEARTBEAT_WINDOW_MS;
      return {
        number: f.number,
        fileName: f.name,
        uploadedAt: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : null,
        active,
        lastSeen: hasHeartbeat ? new Date(heartbeat).toISOString() : null
      };
    });
    return res.status(200).json({
      sessions,
      mongoOk: true
    });
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin session list: settings read failed');
    return res.status(500).json({ error: 'Could not read session settings.' });
  }
});

// DELETE /admin/api/sessions/:number — delete the Mega session file.
// The bot no longer starts sessions from Mega, so this does NOT stop
// a bot session already running from a GitHub secret — it only removes
// the paired file from Mega, so the number no longer shows up as a
// paired session. A number can be re-paired afterwards.
router.delete('/api/sessions/:number', requireAdmin, async (req, res) => {
  const number = cleanNumber(req.params.number);
  if (!NUMBER_RE.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }
  let deleted = false;
  let megaWarning = null;
  try {
    deleted = (await deleteByName(number + '.json')) > 0;
  } catch (error) {
    // The Mega file just stays listed. Say the real reason instead
    // of a bare "Mega delete failed".
    logger.warn({ number, error: error.message }, 'Admin delete: Mega delete failed');
    megaWarning = 'The Mega file could not be removed: ' + (error?.message || 'unknown error') + ' Remove the file from Mega manually if needed.';
  }
  logger.info({ number, deleted }, 'Admin deleted session');
  const body = { deleted, number };
  if (megaWarning) body.megaWarning = megaWarning;
  return res.status(200).json(body);
});

module.exports = router;
