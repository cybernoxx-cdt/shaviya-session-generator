'use strict';
// Pairing-lifecycle tests: the MongoDB fail-fast, the registration
// wait, and the stale-temp sweep. No network, no WhatsApp, no real
// MongoDB: express / pino / qrcode / megajs / ./mongo are stubbed via
// Module._load before requiring the real pair.js. node:test runs each
// test file in its own process, so the stubs are isolated to this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const TEMP_ROOT = path.join(__dirname, '..', 'temp');
const STALE_DIR = path.join(TEMP_ROOT, 'stale-test-dir');

// ---------- Stubs ----------
let mongoAvailable = true;
let mongoDocs = new Map();

class FakeStorage {
  constructor(options, cb) { this.closed = false; setImmediate(() => cb(null)); }
  on() {}
  close() { this.closed = true; }
}
const routes = {};
function fakeRouter() {
  return {
    get(routePath, handler) { routes['GET ' + routePath] = handler; },
    delete(routePath, handler) { routes['DELETE ' + routePath] = handler; }
  };
}
function fakeExpress() {}
fakeExpress.Router = fakeRouter;

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'megajs') return { Storage: FakeStorage };
  if (request === 'express') return fakeExpress;
  if (request === 'pino') return () => ({ info() {}, warn() {}, error() {}, debug() {} });
  if (request === 'qrcode') return { toDataURL: async () => 'data:image/png;base64,xxx' };
  if (request === './mongo') {
    return {
      saveSession: async () => 'test-token',
      deleteSessionByNumber: async () => 0,
      getSessionByNumber: async (number) => (mongoDocs.has(number) ? { number } : null),
      getPairSessionsCollection: async () => {
        if (!mongoAvailable) {
          const error = new Error('MONGODB_URI is not set.');
          error.code = 'MONGO_UNAVAILABLE';
          throw error;
        }
        return {};
      }
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

// The stale-temp sweep runs when pair.js is first required, so the
// stale directory must exist BEFORE the require.
fs.mkdirSync(STALE_DIR, { recursive: true });
fs.writeFileSync(path.join(STALE_DIR, 'creds.json'), '{"noiseKey":{}}');
const pairRouter = require('../pair');

function fakeReq(query) {
  return { query: query || {}, on() {} };
}
function fakeRes() {
  const res = {
    statusCode: null,
    body: null,
    headersSent: false,
    writableEnded: false,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; this.writableEnded = true; return this; },
    on() {}
  };
  return res;
}

// ---------- 1. Stale temp sweep ----------
test('requiring pair.js sweeps stale temp directories left by crashed pairings', () => {
  assert.equal(fs.existsSync(STALE_DIR), false, 'stale temp dir must be removed at startup');
});

// ---------- 2. Registration wait ----------
test('waitForRegisteredCreds resolves once the creds show a finished registration', async () => {
  const { waitForRegisteredCreds } = pairRouter;
  let calls = 0;
  const creds = await waitForRegisteredCreds(() => {
    calls++;
    if (calls < 3) return { registered: false, me: { id: '94771234567@s.whatsapp.net' } };
    return { registered: true, me: { id: '94771234567@s.whatsapp.net' } };
  }, 5000, 5);
  assert.ok(creds);
  assert.equal(creds.registered, true);
  assert.equal(calls, 3);
});

test('waitForRegisteredCreds returns null when registration never completes', async () => {
  const { waitForRegisteredCreds } = pairRouter;
  const creds = await waitForRegisteredCreds(
    () => ({ registered: false, me: { id: '94771234567@s.whatsapp.net' } }),
    60, 10
  );
  assert.equal(creds, null);
});

test('waitForRegisteredCreds returns null when the account identity is missing', async () => {
  const { waitForRegisteredCreds } = pairRouter;
  const creds = await waitForRegisteredCreds(
    () => ({ registered: true, me: null }),
    60, 10
  );
  assert.equal(creds, null);
});

// ---------- 3. MongoDB fail-fast ----------
test('GET /code answers 503 without creating a socket when MongoDB is down', async () => {
  mongoAvailable = false;
  mongoDocs = new Map();
  const res = fakeRes();
  await routes['GET /'](fakeReq({ number: '94771234567' }), res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /MongoDB/);
  // The pairing guard must be released again: a second request for
  // the same number must reach the same 503, not a 409 "already
  // running".
  const res2 = fakeRes();
  await routes['GET /'](fakeReq({ number: '94771234567' }), res2);
  assert.equal(res2.statusCode, 503);
  mongoAvailable = true;
});

// ---------- 4. Wiring (source checks) ----------
test('pairing wiring: fail-fast runs before the socket, close-after-completion is ignored', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'pair.js'), 'utf8');
  const failFastAt = src.indexOf('await getPairSessionsCollection()');
  // The last startSocket() call is the one at the end of runPairing
  // (an earlier one lives in the reconnect timer).
  const startSocketAt = src.lastIndexOf('await startSocket();');
  assert.ok(failFastAt > 0 && startSocketAt > failFastAt, 'MongoDB check must run before the socket starts');
  assert.ok(src.includes("req.on('aborted', () => { if (!completed) cleanup(); });"), 'aborted request must not kill a completed delivery');
  assert.ok(src.includes('if (!completed && !res.writableEnded) cleanup();'), 'closed response must not kill a completed delivery');
  assert.ok(src.includes('await waitForRegisteredCreds(() => state.creds);'), 'delivery must wait for registered creds');
  assert.ok(src.includes('PAIRING_BUSY'), 'a busy service must answer 429');
});
