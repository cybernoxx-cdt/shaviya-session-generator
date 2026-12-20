'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PREFIX = 'SHAVIYA~';

// A session must be one a bot can actually start: the bot refuses
// creds with `registered === false`, so an export from unregistered
// creds would mint a session ID that can never connect. Require the
// registration flag and the account identity as well as the two keys.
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

/**
 * Build the compact SHAVIYA~ format consumed by SHAVIYA-XMD.
 * It includes creds.json AND every JSON Signal/auth key file.
 */
function encodeAuthFolder(directory) {
  const credsPath = path.join(directory, 'creds.json');
  if (!fs.existsSync(credsPath)) {
    throw new Error('Authentication credentials were not saved.');
  }

  const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
  if (!isValidCreds(creds)) {
    throw new Error('The generated credentials are incomplete or invalid.');
  }

  const files = {};
  for (const name of fs.readdirSync(directory)) {
    if (name === 'creds.json' || !name.endsWith('.json')) continue;
    const fullPath = path.join(directory, name);
    if (!fs.statSync(fullPath).isFile()) continue;
    files[name] = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  }

  const payload = { c: creds };
  if (Object.keys(files).length) payload.f = files;

  const input = Buffer.from(JSON.stringify(payload), 'utf8');
  const compressed = zlib.brotliCompressSync(input, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: input.length
    }
  });

  return PREFIX + compressed.toString('base64url');
}

module.exports = { PREFIX, isValidCreds, encodeAuthFolder };
