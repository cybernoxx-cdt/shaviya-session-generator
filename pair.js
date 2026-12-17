'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
// Baileys 7.x is ESM-only; load the official package dynamically from this CommonJS service.
const { upload, deleteByName } = require('./mega');
const { PairingGuard } = require('./pair-guard');

const router = express.Router();
const TEMP_ROOT = path.join(__dirname, 'temp');
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const pairingGuard = new PairingGuard();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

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

  function waitForInitialSync(sock, timeoutMs = 45000) {
    const state = sock.__initialSyncState || { historyReceived: false, contactCount: 0 };
    return new Promise(resolve => {
      let finished = false;
      const finish = (timedOut = false) => {
        if (finished) return;
        if (!timedOut && (!state.historyReceived || state.contactCount === 0)) return;
        finished = true;
        clearTimeout(timer);
        sock.ev.off?.('messaging-history.set', check);
        sock.ev.off?.('contacts.upsert', check);
        sock.ev.off?.('contacts.update', check);
        logger.info({ requestId, historyReceived: state.historyReceived, contactCount: state.contactCount, timedOut }, 'Initial WhatsApp sync wait finished');
        resolve({ historyReceived: state.historyReceived, contactCount: state.contactCount, timedOut });
      };
      const check = () => finish(false);
      const timer = setTimeout(() => finish(true), timeoutMs);
      sock.ev.on('messaging-history.set', check);
      sock.ev.on('contacts.upsert', check);
      sock.ev.on('contacts.update', check);
      check();
    });
  }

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

  req.on('aborted', cleanup);
  res.on('close', () => {
    if (!res.writableEnded) cleanup();
  });

  async function deliverLegacySession(sock, jidNormalizedUser) {
    const ownJid = jidNormalizedUser(sock.user?.id || '');
    if (!ownJid) throw new Error('Could not identify the linked WhatsApp account.');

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

    // Store the JSON credentials on MEGA and send only the compact legacy ID.
    const safeName = String(sock.user.id).split(':')[0].split('@')[0] + '.json';
    // Re-pair cleanup: the old session for this number is superseded.
    // Delete any existing <number>.json first, so only one file per
    // number exists on Mega. Non-fatal: if the list/delete fails, log
    // a warning and continue with the upload.
    try {
      const deleted = await deleteByName(safeName);
      if (deleted > 0) logger.info({ requestId, file: safeName, deleted }, 'Deleted old Mega session file(s) on re-pair');
    } catch (error) {
      logger.warn({ requestId, error: error.message }, 'Re-pair Mega cleanup failed; continuing with the upload');
    }
    const megaUrl = await upload(credsBuffer, safeName);
    const fileReference = megaUrl.replace('https://mega.nz/file/', '');
    if (!/^[A-Za-z0-9_-]{8,}#[A-Za-z0-9_-]{20,}$/.test(fileReference)) {
      throw new Error('MEGA returned an unexpected file link.');
    }
    const sessionId = 'shavi&' + fileReference;
    const sessionIdMessage = await sock.sendMessage(ownJid, { text: sessionId });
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
        syncFullHistory: true,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 30000,
        keepAliveIntervalMs: 20000
      });
      currentSocket = sock;
      // Track initial sync from socket startup so early events are not missed
      // before the connection reaches the open state.
      sock.__initialSyncState = { historyReceived: false, contactCount: 0 };
      sock.ev.on('messaging-history.set', update => {
        sock.__initialSyncState.historyReceived = true;
        sock.__initialSyncState.contactCount += Array.isArray(update?.contacts) ? update.contacts.length : 0;
      });
      sock.ev.on('contacts.upsert', contacts => {
        sock.__initialSyncState.contactCount += Array.isArray(contacts) ? contacts.length : 1;
      });
      sock.ev.on('contacts.update', contacts => {
        sock.__initialSyncState.contactCount += Array.isArray(contacts) ? contacts.length : 1;
      });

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
            // Keep the pairing socket alive while WhatsApp sends its initial
            // history/contact sync. This is bounded so the web request cannot hang forever.
            const syncResult = await waitForInitialSync(sock, 45000);
            if (cleaned) return;
            if (syncResult.timedOut) {
              logger.warn({ requestId, ...syncResult }, 'Initial WhatsApp sync timed out; continuing with the linked session');
            }
            await saveQueue;
            await saveCreds();
            await deliverLegacySession(sock, jidNormalizedUser);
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
                await sock.sendMessage(ownJid, {
                  text: '⚠️ MEGA/session delivery failed. The creds files may already be in this chat. Please contact the bot maintainer and check MEGA_EMAIL / MEGA_PASSWORD configuration.'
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

  await startSocket();
}

// Pair with code: GET /code?number=94771234567
router.get('/', async (req, res) => {
  const number = String(req.query.number || '').replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number with its country code.' });
  }

  const reservation = pairingGuard.reserve(number);
  if (!reservation.allowed) {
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
        if (!res.headersSent && !res.writableEnded) res.status(200).json({ code });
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
  try {
    const deleted = await deleteByName(fileName);
    logger.info({ number, deleted }, 'Mega session file cleanup');
    return res.status(200).json({ deleted: deleted > 0, number });
  } catch (error) {
    logger.warn({ number, error: error.message }, 'Mega session file cleanup failed');
    return res.status(500).json({ deleted: false, number, error: 'Mega cleanup failed.' });
  }
});

// Pair with QR: GET /code/qr  (Server-Sent Events stream)
// Events: {"type":"qr","image":"data:image/png;base64,..."}
//         {"type":"done","message":"..."} | {"type":"error","error":"..."}
router.get('/qr', async (req, res) => {
  const reservation = pairingGuard.reserve(QR_SESSION_KEY);
  if (!reservation.allowed) {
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
