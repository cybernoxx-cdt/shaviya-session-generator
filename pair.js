'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
// Baileys 7.x is ESM-only; load the official package dynamically from this CommonJS service.
const { deleteByName } = require('./mega');
const { saveSession, deleteSessionByNumber, getSessionByNumber, getPairSessionsCollection } = require('./mongo');
const { PairingGuard } = require('./pair-guard');

const router = express.Router();
const TEMP_ROOT = path.join(__dirname, 'temp');
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const pairingGuard = new PairingGuard();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

// A pairing that crashed or was killed mid-flight leaves its temp
// directory (with a live creds.json) behind. Temp directories are
// per-request (random names), so anything present at startup is stale:
// sweep it before the server starts accepting pairings.
(function sweepStaleTempDirs() {
  try {
    if (!fs.existsSync(TEMP_ROOT)) return;
    for (const name of fs.readdirSync(TEMP_ROOT)) {
      removeDirectory(path.join(TEMP_ROOT, name));
    }
  } catch (error) {
    logger.warn({ error: error.message }, 'Stale temp directory sweep failed');
  }
})();

// One QR session at a time, guarded the same way as pairing codes.
const QR_SESSION_KEY = '__qr__';
const PAIRING_TTL_MS = 180000;
const STARTUP_TIMEOUT_MS = 45000;

function makePairCode() {
  let value = '';
  for (let i = 0; i < 8; i++) value += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return value;
}

function removeDirectory(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    logger.warn({ error: error.message }, 'Temporary session cleanup failed');
  }
}

function sendSse(res, event) {
  if (res.writableEnded) return;
  res.write('data: ' + JSON.stringify(event) + '\n\n');
}

// Wait until the in-memory auth creds show a finished registration
// (Baileys sets `registered = true` only when the server's pairing
// confirmation is processed — an async event that can land after the
// socket reports 'open') and carry the account identity. A session ID
// minted from unregistered creds can never connect: the bot refuses
// creds with `registered === false`. Polls `getCreds()` (usually
// `() => state.creds`); resolves with the creds, or null on timeout.
// Exported for tests (see router.waitForRegisteredCreds below).
async function waitForRegisteredCreds(getCreds, timeoutMs = 30000, intervalMs = 500) {
  const startedAt = Date.now();
  for (;;) {
    const creds = getCreds() || {};
    if (creds.registered === true && creds.me && typeof creds.me.id === 'string' && creds.me.id.length > 0) {
      return creds;
    }
    if (Date.now() - startedAt >= timeoutMs) return null;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

// Send a WhatsApp message, once more after a short pause if the first
// attempt fails (a socket that just delivered two documents can still
// drop the next send; the session ID must not be lost to one blip).
async function sendWithOneRetry(sock, jid, content, options) {
  try {
    return await sock.sendMessage(jid, content, options);
  } catch (error) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return sock.sendMessage(jid, content, options);
  }
}

/**
 * Shared pairing-session runner for both flows.
 *
 * Both flows use Baileys' default browser (web-class), exactly as the
 *   generator did before the Android change (afe90b8). The Android
 *   attempt failed live on 2026-12-13: pairing-code was rejected with
 *   400 bad-request for BOTH 'Android (Chrome)' and 'Android (13)',
 *   and QR closed before any scan — so pairing is reverted to the
 *   original working logic. Trade-off, stated plainly: web-class
 *   sessions pair reliably, but WhatsApp withholds view-once media
 *   from web-class devices (Nov 2026, Baileys #2930), so .vv /
 *   auto-forward will not receive view-once content from these
 *   sessions.
 *
 * `respond` carries the mode-specific reply channel:
 *   code: { sendCode(code) }          — one JSON response, socket stays alive
 *   qr:   { sendQr(image), sendDone(message), sendError(message) } — SSE
 * `guardKey` is the PairingGuard key to reserve/release for this session.
 */
async function runPairing({ mode, number, req, res, guardKey, respond }) {
  const requestId = crypto.randomBytes(12).toString('hex');
  const tempDir = path.join(TEMP_ROOT, requestId);
  const silentLogger = pino({ level: 'silent' });
  let currentSocket = null;
  let started = false; // first QR shown (qr mode) or code sent (code mode)
  let completed = false;
  let cleaned = false;
  let reconnecting = false;
  let reconnectAttempts = 0;
  let saveQueue = Promise.resolve();
  let lifecycleTimer = null;
  let startupTimer = null;
  let reconnectTimer = null;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (lifecycleTimer) clearTimeout(lifecycleTimer);
    if (startupTimer) clearTimeout(startupTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    pairingGuard.release(guardKey);
    removeDirectory(tempDir);
    try { currentSocket?.ws?.close(); } catch (_) {}
  }

  function failSession(status, message) {
    if (mode === 'qr') {
      respond.sendError(message);
      try { res.end(); } catch (_) {}
    } else if (!res.headersSent && !res.writableEnded) {
      res.status(status).json({ error: message });
    }
    cleanup();
  }

  function armLifecycleTimer() {
    lifecycleTimer = setTimeout(() => {
      if (!completed) {
        logger.warn({ requestId }, 'Pairing request expired');
        failSession(504, mode === 'qr'
          ? 'The QR code expired. Please request a new one.'
          : 'The pairing code expired. Please request a new code.');
      }
    }, PAIRING_TTL_MS);
  }

  // A closed browser tab (or an aborted request) abandons the pairing
  // — but only while it is still in progress. Once the connection is
  // open the delivery must finish even if the user closed the tab: the
  // session ID would otherwise be lost after the account already
  // linked.
  req.on('aborted', () => { if (!completed) cleanup(); });
  res.on('close', () => {
    if (!completed && !res.writableEnded) cleanup();
  });

  async function deliverLegacySession(sock, jidNormalizedUser, state, saveCreds) {
    const ownJid = jidNormalizedUser(sock.user?.id || '');
    if (!ownJid) throw new Error('Could not identify the linked WhatsApp account.');

    // Never mint a session ID from unregistered creds: Baileys sets
    // `registered = true` only when the server's pairing confirmation
    // is processed, which can land after 'open'. The bot refuses creds
    // with `registered === false`, so saving early would hand the user
    // a session ID that can never connect.
    const registered = await waitForRegisteredCreds(() => state.creds);
    if (!registered) {
      throw new Error('The WhatsApp link did not finish registering in time. Please pair again.');
    }
    await saveCreds();

    const credsPath = path.join(tempDir, 'creds.json');
    if (!fs.existsSync(credsPath)) throw new Error('Authentication credentials were not saved.');
    const credsBuffer = fs.readFileSync(credsPath);

    // Legacy inbox delivery: creds.json attachment first.
    const credsMessage = await sock.sendMessage(ownJid, {
      document: credsBuffer,
      fileName: 'creds.json',
      mimetype: 'application/json',
      caption: '📎 creds.json — keep this file private.'
    });
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Same credentials as a plain-text attachment, quoted to the JSON file.
    await sock.sendMessage(ownJid, {
      document: credsBuffer,
      fileName: 'creds.txt',
      mimetype: 'text/plain',
      caption: '📎 creds.txt — same content, plain text.'
    }, { quoted: credsMessage });
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Store the credentials in MongoDB and send only the compact ID.
    // Re-pairing overwrites the document for this number with a fresh
    // random token, so the old session ID stops working. (Mega is kept
    // only for the old sessions and the cleanup endpoint below.)
    // The number the session is stored under is the one the pairing
    // was requested for — the socket's own id is only the fallback for
    // QR pairings, where no number was entered. Using the socket id
    // unconditionally could key the document under a LID instead of
    // the phone number, and then neither the admin panel nor the
    // cleanup endpoint could ever find it again.
    const saveNumber = (mode === 'code' && number)
      ? number
      : String(sock.user.id).split(':')[0].split('@')[0];
    const creds = JSON.parse(credsBuffer.toString('utf-8'));
    const token = await saveSession(saveNumber, creds);
    const sessionId = 'mongo&' + token;
    const sessionIdMessage = await sendWithOneRetry(sock, ownJid, { text: sessionId });
    await new Promise(resolve => setTimeout(resolve, 1000));

    const description = `*Hey there, SHAVIYA-XMD user!* 👋🏻

✅ Your session has been created successfully.

🔐 *Session ID:* Sent above
⚠️ *Do NOT share this ID*

——————
📢 WhatsApp Channel : 👽

💬 Support : +94707085822

——————
> © Powered by SHAVIYA-XMD 🛟`;

    await sock.sendMessage(ownJid, {
      text: description,
      contextInfo: {
        externalAdReply: {
          title: 'SHAVIYA-XMD',
          thumbnailUrl: 'https://files.catbox.moe/eqmiio.jpg',
          sourceUrl: 'https://wa.me/message/MO4VBJYTBKUOD1',
          mediaType: 1,
          renderLargerThumbnail: true
        }
      }
    }, { quoted: sessionIdMessage });

    logger.info({ requestId }, 'Legacy SHAVIYA session files and ID delivered');
  }

  async function startSocket() {
    if (cleaned || completed) return;
    try {
      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.default;
      const { useMultiFileAuthState, jidNormalizedUser } = baileys;
      if (typeof makeWASocket !== 'function' ||
          typeof useMultiFileAuthState !== 'function' ||
          typeof jidNormalizedUser !== 'function') {
        throw new Error('The installed official Baileys package is missing a required API.');
      }

      fs.mkdirSync(tempDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(tempDir);
      if (cleaned) return;

      const sock = makeWASocket({
        auth: state,
        // No `browser` option on purpose: Baileys' default (web-class) is
        // the original pairing logic that worked before the Android
        // change. Android pairing failed live (see runPairing docs above).
        logger: silentLogger,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 30000,
        keepAliveIntervalMs: 20000
      });
      currentSocket = sock;
      sock.ev.on('creds.update', () => {
        // Skip saves once the session is cleaned up: the temp directory is
        // already gone by then, and a save would only log a bogus ENOENT.
        if (cleaned) return;
        saveQueue = saveQueue.then(() => saveCreds()).catch(error => {
          if (error && error.code === 'ENOENT') {
            logger.debug({ error: error.message }, 'Auth save skipped: temp directory already removed');
            return;
          }
          logger.error({ error: error.message }, 'Could not persist auth update');
        });
      });

      sock.ev.on('connection.update', async update => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !completed && !cleaned) {
          if (mode === 'code') {
            if (started) return;
            started = true;
            try {
              const code = await sock.requestPairingCode(number, makePairCode());
              if (cleaned) return;
              respond.sendCode(code);
              armLifecycleTimer();
            } catch (error) {
              logger.error({ error: error.message, requestId }, 'Pairing code request failed');
              failSession(502, 'Could not create a pairing code. Please try again later.');
            }
          } else {
            // QR flow: every `qr` event is a fresh code. Baileys 7.2.1
            // rotates the QR on expiry and on companion_reg_refresh
            // internally and re-emits connection.update with a new qr,
            // so each event here is simply forwarded to the client.
            try {
              const image = await QRCode.toDataURL(qr, {
                width: 280,
                margin: 1,
                errorCorrectionLevel: 'M',
                color: { dark: '#000000', light: '#ffffff' }
              });
              if (cleaned || completed) return;
              if (!started) {
                started = true;
                armLifecycleTimer();
              }
              respond.sendQr(image);
            } catch (error) {
              logger.error({ error: error.message, requestId }, 'QR image generation failed');
              failSession(500, 'Could not generate the QR code. Please try again.');
            }
          }
        }

        if (connection === 'open' && !completed && !cleaned) {
          completed = true;
          if (lifecycleTimer) clearTimeout(lifecycleTimer);
          if (startupTimer) clearTimeout(startupTimer);
          try {
            await new Promise(resolve => setTimeout(resolve, 5000));
            if (cleaned) return;
            await saveQueue;
            await saveCreds();
            await deliverLegacySession(sock, jidNormalizedUser, state, saveCreds);
            await new Promise(resolve => setTimeout(resolve, 3000));
            if (mode === 'qr') {
              respond.sendDone('Session linked. Your session ID was delivered to your WhatsApp account.');
              try { res.end(); } catch (_) {}
            }
            cleanup();
          } catch (error) {
            logger.error({ error: error.message, requestId }, 'Legacy session generation failed');
            try {
              const ownJid = jidNormalizedUser(sock.user?.id || '');
              if (ownJid) {
                // The registration wait runs before any file is sent,
                // so a timeout there means nothing arrived in the chat
                // yet — say to pair again instead of pointing at files
                // that were never delivered.
                const notRegistered = /did not finish registering/i.test(error?.message || '');
                await sock.sendMessage(ownJid, {
                  text: notRegistered
                    ? '⚠️ The WhatsApp link did not finish registering in time, so no session ID was created. Please pair again.'
                    : '⚠️ Session delivery failed. The creds files may already be in this chat. Please contact the bot maintainer and check MONGODB_URI configuration.'
                });
              }
            } catch (_) {}
            if (mode === 'qr') {
              respond.sendError('Session linked, but delivery of the session files failed. Check your WhatsApp account for the files.');
              try { res.end(); } catch (_) {}
            }
            cleanup();
          }
          return;
        }

        if (connection === 'close' && completed && !cleaned) {
          logger.info({ requestId }, 'Completed pairing socket closed; cleaning temporary session data');
          cleanup();
          return;
        }

        if (connection === 'close' && !completed && !cleaned && !reconnecting) {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          if (statusCode === 401 || statusCode === 440 || reconnectAttempts >= 4) {
            logger.warn({ statusCode, requestId }, 'Pairing socket closed permanently');
            failSession(502, mode === 'qr'
              ? 'The WhatsApp connection closed. Please request a new QR code.'
              : 'The WhatsApp connection closed. Please request a new pairing code.');
            return;
          }
          reconnecting = true;
          reconnectAttempts++;
          reconnectTimer = setTimeout(async () => {
            reconnecting = false;
            if (!cleaned && !completed) await startSocket();
          }, statusCode === 515 ? 700 : 1200);
        }
      });
    } catch (error) {
      logger.error({ error: error.message, requestId }, 'Pairing socket initialization failed');
      failSession(500, 'The pairing service could not start. Please try again later.');
    }
  }

  startupTimer = setTimeout(() => {
    if (!started && !completed && !cleaned) {
      failSession(504, 'WhatsApp did not respond in time. Please try again later.');
    }
  }, STARTUP_TIMEOUT_MS);

  // Fail fast when session storage is unavailable: new pairings save
  // to MongoDB, so creating a WhatsApp socket first would link the
  // account and then fail to save it — the user would get the creds
  // files but no session ID and would have to pair all over again.
  try {
    await getPairSessionsCollection();
  } catch (error) {
    if (error && error.code === 'MONGO_UNAVAILABLE') {
      logger.error({ error: error.message, requestId }, 'Pairing refused: session storage unavailable');
      failSession(503, 'Session storage is unavailable right now (MongoDB). Please try again later.');
      return;
    }
    throw error;
  }

  await startSocket();
}

// Pair with code: GET /code?number=94771234567
router.get('/', async (req, res) => {
  const number = String(req.query.number || '').replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }

  // Warn, don't block: re-pairing a number that already has a session
  // replaces its token, so the old session ID stops working and the
  // bot will fail on its next restart until its SESSION_ID secret is
  // updated. The check is best-effort — if the store cannot be read,
  // the pairing still proceeds and the fail-fast check inside
  // runPairing answers 503.
  let existingSession = false;
  try {
    existingSession = Boolean(await getSessionByNumber(number));
  } catch (error) {
    logger.warn({ number, error: error.message }, 'Re-pair check failed; continuing without the warning');
  }

  const reservation = pairingGuard.reserve(number);
  if (!reservation.allowed) {
    if (reservation.reason === 'busy') {
      return res.status(429).json({
        error: 'The pairing service is busy right now. Please try again in a minute.',
        code: 'PAIRING_BUSY'
      });
    }
    return res.status(409).json({
      error: 'A pairing request for this number is already running. Wait for it to finish.',
      code: 'PAIRING_ALREADY_ACTIVE'
    });
  }

  await runPairing({
    mode: 'code',
    number,
    req,
    res,
    guardKey: number,
    respond: {
      sendCode(code) {
        if (!res.headersSent && !res.writableEnded) {
          const body = { code };
          if (existingSession) {
            body.existingSession = true;
            body.warning = 'This number already has a session. Re-pairing replaces its session ID — update the SESSION_ID secret afterwards, or the bot will stop working on its next restart.';
          }
          res.status(200).json(body);
        }
      }
    }
  });
});

// Delete a logged-out session's Mega file: DELETE /code/:number
// Called by the Zero MD supervisor when a session logs out. Auth:
// the X-Cleanup-Secret header must equal CLEANUP_SECRET. If the
// secret is not configured, the endpoint is disabled (503).
router.delete('/:number', async (req, res) => {
  const configuredSecret = (process.env.CLEANUP_SECRET || '').trim();
  if (!configuredSecret) {
    return res.status(503).json({ error: 'Cleanup endpoint is disabled (CLEANUP_SECRET is not set).' });
  }
  const provided = String(req.headers['x-cleanup-secret'] || '');
  if (provided !== configuredSecret) {
    return res.status(403).json({ error: 'Forbidden.' });
  }
  const number = String(req.params.number || '').replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }
  const fileName = number + '.json';
  // New sessions live in MongoDB; old ones are Mega files. Delete
  // from both stores so the number is fully unpaired either way. A
  // Mega failure must not mask a successful MongoDB delete (and a
  // missing Mega setup must not make every cleanup fail): the MongoDB
  // document is the live session now, so report on it and carry the
  // Mega problem as a warning instead.
  let mongoDeleted = 0;
  let mongoError = null;
  try {
    mongoDeleted = await deleteSessionByNumber(number);
  } catch (error) {
    mongoError = error;
    logger.warn({ number, error: error.message }, 'MongoDB session cleanup failed');
  }
  let megaDeleted = 0;
  let megaError = null;
  try {
    megaDeleted = await deleteByName(fileName);
  } catch (error) {
    megaError = error;
    logger.warn({ number, error: error.message }, 'Mega session file cleanup failed');
  }
  const total = (mongoDeleted || 0) + (megaDeleted || 0);
  logger.info({ number, deleted: total }, 'Session cleanup');
  if (total > 0) {
    const body = { deleted: true, number, mongoDeleted: mongoDeleted || 0, megaDeleted };
    if (megaError) body.megaWarning = 'The Mega file could not be removed: ' + (megaError.message || 'unknown error');
    if (mongoError) body.mongoWarning = 'The MongoDB session could not be removed: ' + (mongoError.message || 'unknown error');
    return res.status(200).json(body);
  }
  // Nothing was deleted. That is a firm answer when at least one store
  // answered (it confirmed there was nothing there); it is a failure
  // only when every store errored and nothing could be confirmed.
  const confirmedAbsence = !mongoError || !megaError;
  if (confirmedAbsence) {
    const body = { deleted: false, number, mongoDeleted: 0, megaDeleted: 0 };
    if (megaError) body.megaWarning = 'The Mega file could not be removed: ' + (megaError.message || 'unknown error');
    if (mongoError) body.mongoWarning = 'The MongoDB session could not be removed: ' + (mongoError.message || 'unknown error');
    return res.status(200).json(body);
  }
  const reason = 'MongoDB cleanup failed: ' + (mongoError.message || 'unknown error') + ' Mega cleanup failed: ' + (megaError.message || 'unknown error');
  return res.status(500).json({ deleted: false, number, error: reason });
});

// Pair with QR: GET /code/qr  (Server-Sent Events stream)
// Events: {"type":"qr","image":"data:image/png;base64,..."}
//         {"type":"done","message":"..."} | {"type":"error","error":"..."}
router.get('/qr', async (req, res) => {
  const reservation = pairingGuard.reserve(QR_SESSION_KEY);
  if (!reservation.allowed) {
    if (reservation.reason === 'busy') {
      return res.status(429).json({
        error: 'The pairing service is busy right now. Please try again in a minute.',
        code: 'PAIRING_BUSY'
      });
    }
    return res.status(409).json({
      error: 'A QR pairing session is already running. Wait for it to finish.',
      code: 'PAIRING_ALREADY_ACTIVE'
    });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');

  await runPairing({
    mode: 'qr',
    number: null,
    req,
    res,
    guardKey: QR_SESSION_KEY,
    respond: {
      sendQr(image) {
        sendSse(res, { type: 'qr', image });
      },
      sendDone(message) {
        sendSse(res, { type: 'done', message });
      },
      sendError(message) {
        sendSse(res, { type: 'error', error: message });
      }
    }
  });
});

module.exports = router;
// Test hooks (the router itself is the default export, kept for
// index.js). waitForRegisteredCreds is exported so tests can prove
// the registration wait without a live WhatsApp pairing.
module.exports.waitForRegisteredCreds = waitForRegisteredCreds;
