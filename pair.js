'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  jidNormalizedUser
} = require('@dnuzi/baileys');
const { encodeAuthFolder } = require('./session-codec');

const router = express.Router();
const TEMP_ROOT = path.join(__dirname, 'temp');
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const activeNumbers = new Set();
const recentRequests = new Map();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

function makePairCode() {
  let value = '';
  for (let i = 0; i < 8; i++) {
    value += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return value;
}

function removeDirectory(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    logger.warn({ error: error.message }, 'Temporary session cleanup failed');
  }
}

function normalizeNumber(value) {
  return String(value || '').replace(/\D/g, '');
}

router.get('/', async (req, res) => {
  const number = normalizeNumber(req.query.number);
  const ip = req.ip || req.socket.remoteAddress || 'unknown';

  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return res.status(400).json({
      error: 'Enter a valid WhatsApp number with its country code.'
    });
  }

  const now = Date.now();
  const previous = recentRequests.get(ip) || 0;
  if (now - previous < 15000) {
    return res.status(429).json({
      error: 'Please wait a few seconds before requesting another code.'
    });
  }
  if (activeNumbers.has(number)) {
    return res.status(409).json({
      error: 'A pairing request for this number is already running.'
    });
  }

  recentRequests.set(ip, now);
  activeNumbers.add(number);

  const requestId = crypto.randomBytes(12).toString('hex');
  const tempDir = path.join(TEMP_ROOT, requestId);
  const silentLogger = pino({ level: 'silent' });

  let currentSocket = null;
  let pairingRequested = false;
  let completed = false;
  let cleaned = false;
  let reconnecting = false;
  let reconnectAttempts = 0;
  let saveQueue = Promise.resolve();
  let lifecycleTimer = null;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (lifecycleTimer) clearTimeout(lifecycleTimer);
    activeNumbers.delete(number);
    removeDirectory(tempDir);
    try {
      currentSocket?.ws?.close();
    } catch (_) {}
  }

  function failBeforeCode(status, message) {
    if (!res.headersSent && !res.writableEnded) {
      res.status(status).json({ error: message });
    }
    cleanup();
  }

  async function startSocket() {
    if (cleaned || completed) return;

    try {
      fs.mkdirSync(tempDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(tempDir);

      const sock = makeWASocket({
        auth: state,
        logger: silentLogger,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 30000,
        keepAliveIntervalMs: 20000
      });

      currentSocket = sock;

      // Register this before pairing is requested so no credential update is missed.
      sock.ev.on('creds.update', () => {
        saveQueue = saveQueue
          .then(() => saveCreds())
          .catch((error) => {
            logger.error({ error: error.message }, 'Could not persist auth update');
          });
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !pairingRequested && !completed && !cleaned) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(number, makePairCode());
            if (!res.headersSent && !res.writableEnded) {
              res.status(200).json({ code });
            }
            lifecycleTimer = setTimeout(() => {
              if (!completed) {
                logger.warn({ requestId }, 'Pairing request expired');
                cleanup();
              }
            }, 180000);
          } catch (error) {
            logger.error({ error: error.message, requestId }, 'Pairing code request failed');
            failBeforeCode(502, 'Could not create a pairing code. Please try again.');
          }
        }

        if (connection === 'open' && !completed && !cleaned) {
          completed = true;
          try {
            await new Promise((resolve) => setTimeout(resolve, 1200));
            await saveQueue;
            await saveCreds();

            const sessionId = encodeAuthFolder(tempDir);
            if (sessionId.length > 60000) {
              throw new Error('The generated session is too large to deliver safely.');
            }

            const ownJid = jidNormalizedUser(sock.user?.id || '');
            if (!ownJid) throw new Error('Could not identify the linked WhatsApp account.');

            const sessionMessage = await sock.sendMessage(ownJid, {
              text: sessionId
            });

            await sock.sendMessage(ownJid, {
              text: [
                'SHAVIYA session generated successfully.',
                '',
                'Copy the complete SHAVIYA~ session ID above into your bot SESSION_ID setting.',
                'Keep it private. Anyone with this ID may be able to access the linked session.',
                '',
                'All authentication key files are included in this compact session.'
              ].join('\n')
            }, { quoted: sessionMessage });

            logger.info({ requestId }, 'Session generated and delivered to the linked account');
            setTimeout(cleanup, 1500);
          } catch (error) {
            logger.error({ error: error.message, requestId }, 'Session generation failed');
            try {
              const ownJid = jidNormalizedUser(sock.user?.id || '');
              if (ownJid) {
                await sock.sendMessage(ownJid, {
                  text: 'Session generation failed. Please try pairing again. Error: ' + error.message
                });
              }
            } catch (_) {}
            cleanup();
          }
          return;
        }

        if (connection === 'close' && !completed && !cleaned && !reconnecting) {
          const statusCode = lastDisconnect?.error?.output?.statusCode;

          // 401 = logged out; 440 = another linked connection replaced this one.
          if (statusCode === 401 || statusCode === 440 || reconnectAttempts >= 4) {
            logger.warn({ statusCode, requestId }, 'Pairing socket closed permanently');
            if (!res.headersSent) {
              failBeforeCode(502, 'The WhatsApp connection closed. Please request a new pairing code.');
            } else {
              cleanup();
            }
            return;
          }

          reconnecting = true;
          reconnectAttempts += 1;
          setTimeout(async () => {
            reconnecting = false;
            if (!cleaned && !completed) await startSocket();
          }, statusCode === 515 ? 700 : 1200);
        }
      });
    } catch (error) {
      logger.error({ error: error.message, requestId }, 'Pairing socket initialization failed');
      failBeforeCode(500, 'The pairing service could not start. Please try again later.');
    }
  }

  await startSocket();

  // If WhatsApp never provides a pairing QR event, release the request cleanly.
  setTimeout(() => {
    if (!pairingRequested && !completed && !cleaned) {
      failBeforeCode(504, 'WhatsApp did not respond in time. Please try again.');
    }
  }, 45000);
});

module.exports = router;
