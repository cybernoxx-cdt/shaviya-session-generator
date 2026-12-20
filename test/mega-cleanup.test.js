'use strict';
// Mega auto-cleanup tests (2026-12-15, Part 1).
// No network, no Mega login, no npm deps installed: megajs / express /
// pino / qrcode are stubbed via Module._load before requiring the real
// mega.js and pair.js. node:test runs each test file in its own process,
// so the stub is isolated to this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// ---------- Stubs (record calls) ----------
let fakeFiles = [];
let deleteCalls = [];
let uploadCalls = [];

function makeFakeFile(name, { failDelete = false } = {}) {
  return {
    name,
    delete(permanent, cb) {
      deleteCalls.push({ name, permanent });
      if (failDelete) cb(new Error('mega delete failed'));
      else cb(null);
    },
    link(cb) { cb(null, 'https://mega.nz/file/AbCdEfGh#XyZ0123456789abcdefghij'); }
  };
}

class FakeStorage {
  constructor(options, cb) {
    this.options = options;
    this.root = { children: fakeFiles };
    this.closed = false;
    setImmediate(() => cb(null));
  }
  on() {}
  close() { this.closed = true; }
  upload(opts, buffer, cb) {
    uploadCalls.push(opts);
    setImmediate(() => cb(null, makeFakeFile(opts.name)));
  }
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
  return originalLoad.call(this, request, parent, isMain);
};

// ---------- Real modules under test (deps stubbed above) ----------
process.env.MEGA_EMAIL = 'test@example.com';
process.env.MEGA_PASSWORD = 'testpass';
const mega = require('../mega');
const pairRouter = require('../pair'); // registers routes into `routes`

function fakeRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
  return res;
}

function resetMega(files) {
  fakeFiles = files;
  deleteCalls = [];
  uploadCalls = [];
}

// ---------- 1. deleteByName ----------
test('deleteByName deletes only the file with that exact name and returns the count', async () => {
  resetMega([
    makeFakeFile('94771234567.json'),
    makeFakeFile('94771234567.json'),
    makeFakeFile('94779998888.json'),
    makeFakeFile('94771234567.txt')
  ]);
  const deleted = await mega.deleteByName('94771234567.json', 5000);
  assert.equal(deleted, 2);
  assert.equal(deleteCalls.length, 2);
  assert.ok(deleteCalls.every(c => c.name === '94771234567.json' && c.permanent === true));
});

test('deleteByName returns 0 and deletes nothing when no file matches', async () => {
  resetMega([makeFakeFile('94779998888.json')]);
  const deleted = await mega.deleteByName('94771234567.json', 5000);
  assert.equal(deleted, 0);
  assert.equal(deleteCalls.length, 0);
});

test('deleteByName rejects when MEGA credentials are missing', async () => {
  const savedEmail = process.env.MEGA_EMAIL;
  delete process.env.MEGA_EMAIL;
  await assert.rejects(() => mega.deleteByName('94771234567.json', 5000), /MEGA_EMAIL/);
  process.env.MEGA_EMAIL = savedEmail;
});

test('deleteByName rejects when a file delete fails', async () => {
  resetMega([makeFakeFile('94771234567.json', { failDelete: true })]);
  await assert.rejects(() => mega.deleteByName('94771234567.json', 5000), /mega delete failed/);
});

// ---------- 2. Re-pair wiring (source check) ----------
// deliverLegacySession is nested inside runPairing and only runs after a
// live WhatsApp pairing (Baileys is not installed here), so its wiring
// is verified by reading the code it will execute: new pairings save to
// MongoDB (saveSession upserts by number with a fresh token, so the old
// session ID stops working) and the session ID is `mongo&<token>` — the
// Mega upload is gone from this path. (The token-replacement behaviour
// itself is covered in mongo.test.js.)
test('re-pair: session is saved to MongoDB with a fresh token, no Mega upload', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'pair.js'), 'utf8');
  assert.ok(src.includes("require('./mongo')"), 'mongo store required in pair.js');
  assert.ok(src.includes('saveSession'), 'saveSession used in pair.js');
  assert.ok(src.includes('await saveSession(saveNumber, creds);'), 'saveSession call present in pair.js');
  assert.ok(src.includes("const sessionId = 'mongo&' + token;"), 'session ID is mongo&<token>');
  assert.ok(!src.includes('await upload(credsBuffer, safeName);'), 'no Mega upload in the pairing path');
  assert.ok(!src.includes('shavi&'), 'no legacy shavi& session ID is issued');
  // The number saved is the requested one in code mode (the socket id
  // is only the QR fallback) — a LID socket id must never key the doc.
  assert.ok(src.includes("(mode === 'code' && number)"), 'code mode saves under the requested number');
  assert.ok(!src.includes('const number = String(sock.user.id)'), 'no shadowing of the requested number');
});

// ---------- 3. DELETE /code/:number endpoint ----------
test('DELETE endpoint returns 503 when CLEANUP_SECRET is not set', async () => {
  delete process.env.CLEANUP_SECRET;
  const res = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: {} }, res);
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /CLEANUP_SECRET/);
});

test('DELETE endpoint returns 403 without the header and with a wrong secret', async () => {
  process.env.CLEANUP_SECRET = 's3cret';
  deleteCalls = []; // drop calls recorded by the earlier deleteByName tests
  const noHeader = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: {} }, noHeader);
  assert.equal(noHeader.statusCode, 403);
  const wrong = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: { 'x-cleanup-secret': 'nope' } }, wrong);
  assert.equal(wrong.statusCode, 403);
  assert.equal(deleteCalls.length, 0, 'no Mega delete attempted on 403');
});

test('DELETE endpoint returns 400 for an invalid number', async () => {
  process.env.CLEANUP_SECRET = 's3cret';
  for (const bad of ['abc', '123', '094771234567']) {
    const res = fakeRes();
    await routes['DELETE /:number']({ params: { number: bad }, headers: { 'x-cleanup-secret': 's3cret' } }, res);
    assert.equal(res.statusCode, 400, bad);
  }
});

test('DELETE endpoint returns 200 and deletes the file with the right secret', async () => {
  process.env.CLEANUP_SECRET = 's3cret';
  resetMega([makeFakeFile('94771234567.json'), makeFakeFile('94779998888.json')]);
  const res = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: { 'x-cleanup-secret': 's3cret' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, true);
  assert.equal(res.body.number, '94771234567');
  assert.equal(res.body.megaDeleted, 1);
  // In this test env MongoDB is unreachable, so the MongoDB side is
  // reported as a warning instead of failing the whole cleanup.
  assert.match(res.body.mongoWarning || '', /MONGODB_URI/);
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].name, '94771234567.json');
});

test('DELETE endpoint returns 200 {deleted:false} when the file is already gone', async () => {
  process.env.CLEANUP_SECRET = 's3cret';
  resetMega([makeFakeFile('94779998888.json')]);
  const res = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: { 'x-cleanup-secret': 's3cret' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, false);
  assert.equal(res.body.number, '94771234567');
  assert.equal(res.body.megaDeleted, 0);
});

test('DELETE endpoint returns 500 when the Mega delete fails', async () => {
  process.env.CLEANUP_SECRET = 's3cret';
  resetMega([makeFakeFile('94771234567.json', { failDelete: true })]);
  const res = fakeRes();
  await routes['DELETE /:number']({ params: { number: '94771234567' }, headers: { 'x-cleanup-secret': 's3cret' } }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.deleted, false);
  assert.equal(res.body.number, '94771234567');
  assert.match(res.body.error || '', /Mega cleanup failed/);
});
