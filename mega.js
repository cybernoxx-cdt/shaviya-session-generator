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

// Permanently delete every file in the Mega root whose name is exactly
// `fileName` (e.g. `94771234567.json`). Resolves with the number of
// files deleted (0 when none matched). Rejects on login/list failure.
function deleteByName(fileName, timeoutMs = 45000) {
  return new Promise(async (resolve, reject) => {
    const email = (process.env.MEGA_EMAIL || '').trim();
    const password = process.env.MEGA_PASSWORD || '';
    if (!email || !password) {
      reject(new Error('MEGA_EMAIL / MEGA_PASSWORD environment variables are not configured.'));
      return;
    }
    let storage;
    let settled = false;
    const finish = (error, deleted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { storage?.close(); } catch (_) {}
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(deleted);
    };
    const timer = setTimeout(() => finish(new Error('MEGA delete timed out.')), timeoutMs);
    try {
      // megajs mutates its login options, so use a fresh object for each call.
      storage = new mega.Storage({ email, password, userAgent: USER_AGENT }, error => {
        if (error) return finish(error);
        try {
          const matches = (storage.root?.children || []).filter(f => f && f.name === fileName);
          if (!matches.length) return finish(null, 0);
          let done = 0;
          let failed = null;
          for (const file of matches) {
            file.delete(true, deleteError => {
              if (deleteError && !failed) failed = deleteError;
              if (++done === matches.length) finish(failed, failed ? 0 : matches.length);
            });
          }
        } catch (listError) {
          finish(listError);
        }
      });
      storage.on('error', finish);
    } catch (error) {
      finish(error);
    }
  });
}

module.exports = { upload, deleteByName, listSessionFiles };

// List the session files in the Mega root: every file whose name is
// exactly `<digits>.json`. Returns an array of { name, number, timestamp }
// (timestamp is the file's Unix time in seconds, 0 when unknown), sorted
// by number. Only the NEWEST file per number is returned — the same rule
// the Zero MD bot uses when it discovers sessions — duplicates are
// counted but dropped from the result.
function listSessionFiles(timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const email = (process.env.MEGA_EMAIL || '').trim();
    const password = process.env.MEGA_PASSWORD || '';
    if (!email || !password) {
      reject(new Error('MEGA_EMAIL / MEGA_PASSWORD environment variables are not configured.'));
      return;
    }
    let storage;
    let settled = false;
    const finish = (error, files) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { storage?.close(); } catch (_) {}
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(files);
    };
    const timer = setTimeout(() => finish(new Error('MEGA list timed out.')), timeoutMs);
    try {
      // megajs mutates its login options, so use a fresh object for each call.
      storage = new mega.Storage({ email, password, userAgent: USER_AGENT }, error => {
        if (error) return finish(error);
        try {
          const newestByNumber = new Map();
          for (const file of storage.root?.children || []) {
            if (!file || !/^\d+\.json$/.test(file.name || '')) continue;
            const number = file.name.slice(0, -5);
            const timestamp = Number(file.timestamp) || 0;
            const current = newestByNumber.get(number);
            if (!current || timestamp > current.timestamp) {
              newestByNumber.set(number, { name: file.name, number, timestamp });
            }
          }
          const files = [...newestByNumber.values()].sort((a, b) =>
            a.number < b.number ? -1 : a.number > b.number ? 1 : 0);
          finish(null, files);
        } catch (listError) {
          finish(listError);
        }
      });
      storage.on('error', finish);
    } catch (error) {
      finish(error);
    }
  });
}
