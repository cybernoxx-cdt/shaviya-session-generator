'use strict';

const mega = require('megajs');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36';

function upload(data, fileName, timeoutMs = 45000) {
  return new Promise(async (resolve, reject) => {
    const email = (process.env.MEGA_EMAIL || '').trim();
    const password = process.env.MEGA_PASSWORD || '';
    if (!email || !password) {
      reject(new Error('MEGA_EMAIL / MEGA_PASSWORD environment variables are not configured.'));
      return;
    }

    let buffer = data;
    if (!Buffer.isBuffer(data)) {
      try {
        const chunks = [];
        for await (const chunk of data) chunks.push(Buffer.from(chunk));
        buffer = Buffer.concat(chunks);
      } catch (error) {
        reject(error);
        return;
      }
    }

    let storage;
    let settled = false;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { storage?.close(); } catch (_) {}
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(url);
    };
    const timer = setTimeout(
      () => finish(new Error('MEGA upload timed out.')),
      timeoutMs
    );

    try {
      // megajs mutates its login options, so use a fresh object for each upload.
      storage = new mega.Storage({ email, password, userAgent: USER_AGENT }, error => {
        if (error) return finish(error);
        try {
          storage.upload({ name: fileName, size: buffer.length }, buffer, (uploadError, file) => {
            if (uploadError) return finish(uploadError);
            file.link((linkError, url) => finish(linkError, url));
          });
        } catch (uploadError) {
          finish(uploadError);
        }
      });
      storage.on('error', finish);
    } catch (error) {
      finish(error);
    }
  });
}

module.exports = { upload };
