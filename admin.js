'use strict';

// Admin panel API for the SHAVIYA session generator.
//
// Lets the owner see the paired WhatsApp numbers (their document in
// the MongoDB `pair_sessions` collection, and — for old sessions —
// their <number>.json file on Mega) and which ones are still logged
// in. The panel shows non-logout sessions: a session counts as Active
// when the bot has written a `sessionAlive:<digits>` heartbeat within
// the last 5 minutes (the bot writes one every 60s while a session is
// connected). Delete removes the number from MongoDB and its Mega
// file if one exists — it does not stop a bot session already running
// from a GitHub secret; the bot no longer starts sessions from Mega,
// so there is no auto-start or per-session on/off switch any more.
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
const { listSessions, deleteSessionByNumber } = require('./mongo');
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
// MongoDB `pair_sessions` is the live store (every session minted
// since Dec 19); Mega files are the old sessions. The two are merged
// by number — a number in both shows once, with source 'both'. A Mega
// listing failure no longer blanks the whole panel: the MongoDB rows
// are still returned with a megaWarning.
router.get('/api/sessions', requireAdmin, async (req, res) => {
  let collection;
  try {
    collection = await getSettingsCollection();
  } catch (error) {
    return mongoUnavailable(res, error);
  }
  let mongoDocs;
  try {
    mongoDocs = await listSessions();
  } catch (error) {
    return mongoUnavailable(res, error);
  }
  let files = [];
  let megaWarning = null;
  try {
    files = await listSessionFiles();
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin session list: Mega listing failed');
    megaWarning = 'Could not list Mega session files: ' + (error?.message || 'unknown error');
  }
  try {
    const byNumber = new Map();
    for (const doc of mongoDocs) {
      byNumber.set(doc.number, {
        number: doc.number,
        fileName: null,
        uploadedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : (doc.createdAt ? new Date(doc.createdAt).toISOString() : null),
        source: 'mongo'
      });
    }
    for (const f of files) {
      const existing = byNumber.get(f.number);
      if (existing) {
        existing.source = 'both';
        if (!existing.fileName) existing.fileName = f.name;
        if (!existing.uploadedAt && f.timestamp) existing.uploadedAt = new Date(f.timestamp * 1000).toISOString();
      } else {
        byNumber.set(f.number, {
          number: f.number,
          fileName: f.name,
          uploadedAt: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : null,
          source: 'mega'
        });
      }
    }
    const keys = [];
    // Heartbeats the bot writes every 60s while a session is connected.
    byNumber.forEach((_, number) => keys.push('sessionAlive:' + number));
    const values = await readSettings(collection, keys);
    const now = Date.now();
    const sessions = [...byNumber.values()].map(s => {
      const heartbeat = Number(values.get('sessionAlive:' + s.number));
      const hasHeartbeat = Number.isFinite(heartbeat) && heartbeat > 0;
      // Active = heartbeat within the last 5 minutes. A heartbeat a
      // little in the future (clock skew) still counts as active.
      const active = hasHeartbeat && (now - heartbeat) <= HEARTBEAT_WINDOW_MS;
      return {
        number: s.number,
        fileName: s.fileName,
        uploadedAt: s.uploadedAt,
        source: s.source,
        active,
        lastSeen: hasHeartbeat ? new Date(heartbeat).toISOString() : null
      };
    });
    const body = {
      sessions,
      mongoOk: true
    };
    if (megaWarning) body.megaWarning = megaWarning;
    return res.status(200).json(body);
  } catch (error) {
    logger.warn({ error: error.message }, 'Admin session list: settings read failed');
    return res.status(500).json({ error: 'Could not read session settings.' });
  }
});

// DELETE /admin/api/sessions/:number — delete the session from MongoDB
// and its Mega file if one exists. The bot no longer starts sessions
// from Mega, so this does NOT stop a bot session already running from
// a GitHub secret — it only removes the paired session, so the number
// no longer shows up as a paired session and cannot be started again
// from its old session ID. A number can be re-paired afterwards.
router.delete('/api/sessions/:number', requireAdmin, async (req, res) => {
  const number = cleanNumber(req.params.number);
  if (!NUMBER_RE.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }
  let mongoDeleted = 0;
  let mongoError = null;
  try {
    mongoDeleted = await deleteSessionByNumber(number);
  } catch (error) {
    mongoError = error;
    logger.warn({ number, error: error.message }, 'Admin delete: MongoDB delete failed');
  }
  let megaDeleted = false;
  let megaWarning = null;
  try {
    megaDeleted = (await deleteByName(number + '.json')) > 0;
  } catch (error) {
    // The MongoDB document is the live session now; a Mega failure
    // must not pretend the delete failed when the document is gone.
    logger.warn({ number, error: error.message }, 'Admin delete: Mega delete failed');
    megaWarning = 'The Mega file could not be removed: ' + (error?.message || 'unknown error') + ' Remove the file from Mega manually if needed.';
  }
  const deleted = (mongoDeleted || 0) > 0 || megaDeleted;
  logger.info({ number, deleted }, 'Admin deleted session');
  const body = { deleted, number, mongoDeleted: mongoDeleted || 0, megaDeleted };
  if (megaWarning) body.megaWarning = megaWarning;
  if (mongoError) body.mongoWarning = 'The MongoDB session could not be removed: ' + (mongoError.message || 'unknown error');
  // Nothing deleted and nothing could be confirmed (both stores
  // errored) is a failure, not a clean "already gone".
  if (!deleted && mongoError && megaWarning) {
    return res.status(500).json({ ...body, error: 'Could not delete the session: ' + body.mongoWarning + ' ' + megaWarning });
  }
  return res.status(200).json(body);
});

module.exports = router;
