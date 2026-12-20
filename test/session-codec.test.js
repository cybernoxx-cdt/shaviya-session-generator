'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { PREFIX, isValidCreds, encodeAuthFolder } = require('../session-codec');

test('encodes the SHAVIYA~ payload with credentials and every auth key file', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shaviya-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const creds = {
    noiseKey: { type: 'Buffer', data: [1, 2, 3] },
    signedIdentityKey: { type: 'Buffer', data: [4, 5, 6] },
    registrationId: 12345,
    registered: true,
    me: { id: '94771234567@s.whatsapp.net', name: '~' }
  };
  const keyFile = { key: { type: 'Buffer', data: [7, 8, 9] } };

  fs.writeFileSync(path.join(directory, 'creds.json'), JSON.stringify(creds));
  fs.writeFileSync(path.join(directory, 'pre-key-1.json'), JSON.stringify(keyFile));
  fs.writeFileSync(path.join(directory, 'app-state-sync-key-1.json'), JSON.stringify({ keyData: 'sample' }));

  const sessionId = encodeAuthFolder(directory);
  assert.ok(sessionId.startsWith(PREFIX));

  const compressed = Buffer.from(sessionId.slice(PREFIX.length), 'base64url');
  const payload = JSON.parse(zlib.brotliDecompressSync(compressed).toString('utf8'));

  assert.deepEqual(payload.c, creds);
  assert.deepEqual(payload.f['pre-key-1.json'], keyFile);
  assert.deepEqual(payload.f['app-state-sync-key-1.json'], { keyData: 'sample' });
});

test('rejects incomplete credential objects', () => {
  assert.equal(isValidCreds({ noiseKey: {} }), false);
  assert.equal(isValidCreds({ signedIdentityKey: {} }), false);
  assert.equal(isValidCreds({
    noiseKey: {},
    signedIdentityKey: {}
  }), false, 'unregistered creds must not validate');
  assert.equal(isValidCreds({
    noiseKey: {},
    signedIdentityKey: {},
    registered: true
  }), false, 'creds without an account identity must not validate');
  assert.equal(isValidCreds({
    noiseKey: {},
    signedIdentityKey: {},
    registered: true,
    me: { id: '94771234567@s.whatsapp.net' }
  }), true);
});

test('uses maximum Brotli compression for compact session exports', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shaviya-session-large-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const creds = {
    noiseKey: { type: 'Buffer', data: Array.from({ length: 256 }, (_, i) => i % 256) },
    signedIdentityKey: { type: 'Buffer', data: Array.from({ length: 256 }, (_, i) => (i * 7) % 256) },
    registrationId: 12345,
    registered: true,
    me: { id: '94771234567@s.whatsapp.net', name: '~' }
  };
  fs.writeFileSync(path.join(directory, 'creds.json'), JSON.stringify(creds));
  for (let i = 0; i < 30; i++) {
    fs.writeFileSync(path.join(directory, 'pre-key-' + i + '.json'), JSON.stringify({
      key: { type: 'Buffer', data: Array.from({ length: 512 }, (_, j) => (j + i) % 256) },
      id: i
    }));
  }
  const sessionId = encodeAuthFolder(directory);
  const compressed = Buffer.from(sessionId.slice(PREFIX.length), 'base64url');
  const decoded = JSON.parse(zlib.brotliDecompressSync(compressed).toString('utf8'));
  assert.equal(Object.keys(decoded.f).length, 30);
  assert.deepEqual(decoded.c, creds);
});
