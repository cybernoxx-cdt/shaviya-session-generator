'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const pino = require('pino');
// Baileys 7.x is ESM-only; load the official package dynamically from this CommonJS service.
const { upload } = require('./mega');
const { PairingGuard } = require('./pair-guard');

const router = express.Router();
const TEMP_ROOT = path.join(__dirname, 'temp');
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const pairingGuard = new PairingGuard();
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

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
  let startupTimer = null;
  let reconnectTimer = null;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (lifecycleTimer) clearTimeout(lifecycleTimer);
    if (startupTimer) clearTimeout(startupTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    pairingGuard.release(number);
    removeDirectory(tempDir);
    try { currentSocket?.ws?.close(); } catch (_) {}
  }

  function failBeforeCode(status, message) {
    if (!res.headersSent && !res.writableEnded) res.status(status).json({ error: message });
    cleanup();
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
      const { useMultiFileAuthState, jidNormalizedUser, Browsers } = baileys;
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
        // Android-class identity: WhatsApp withholds view-once media from web-class devices (Nov 2026).
        browser: Browsers.android('Chrome'),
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
        saveQueue = saveQueue.then(() => saveCreds()).catch(error => {
          logger.error({ error: error.message }, 'Could not persist auth update');
        });
      });

      sock.ev.on('connection.update', async update => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !pairingRequested && !completed && !cleaned) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(number, makePairCode());
            if (cleaned) return;
            if (!res.headersSent && !res.writableEnded) res.status(200).json({ code });
            lifecycleTimer = setTimeout(() => {
              if (!completed) {
                logger.warn({ requestId }, 'Pairing request expired');
                cleanup();
              }
            }, 180000);
          } catch (error) {
            logger.error({ error: error.message, requestId }, 'Pairing code request failed');
            failBeforeCode(502, 'Could not create a pairing code. Please try again later.');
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
            await deliverLegacySession(sock, jidNormalizedUser);
            await new Promise(resolve => setTimeout(resolve, 3000));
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
            if (!res.headersSent) failBeforeCode(502, 'The WhatsApp connection closed. Please request a new pairing code.');
            else cleanup();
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
      failBeforeCode(500, 'The pairing service could not start. Please try again later.');
    }
  }

  startupTimer = setTimeout(() => {
    if (!pairingRequested && !completed && !cleaned) {
      failBeforeCode(504, 'WhatsApp did not respond in time. Please try again later.');
    }
  }, 45000);

  await startSocket();
});

module.exports = router;
