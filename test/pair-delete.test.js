'use strict';
// DELETE /code/:number tests: a Mega failure must not mask a
// successful MongoDB delete, and a failure is a 500 only when no
// store could confirm anything. No network, no real MongoDB or Mega:
// express / pino / qrcode / megajs / ./mongo are stubbed via
// Module._load before requiring the real pair.js. node:test runs each
// test file in its own process, so the stubs are isolated to this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// ---------- Stubs (mutable per test) ----------
let mongoDeleteCount = 0;
let mongoDeleteError = null;
let megaFiles = [];
let megaDeleteError = null;

class FakeFile {
  constructor(name) { this.name = name; }
  delete(permanent, cb) {
    if (megaDeleteError) cb(megaDeleteError);
    else cb(null);
  }
  link(cb) { cb(null, 'https://mega.nz/file/x#y'); }
}
class FakeStorage {
  constructor(options, cb) { this.root = { children: megaFiles }; setImmediate(() => cb(null)); }
  on() {}
  close() {}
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
      deleteSessionByNumber: async () => {
        if (mongoDeleteError) throw mongoDeleteError;
        return mongoDeleteCount;
      },
      getSessionByNumber: async () => null,
      getPairSessionsCollection: async () => ({})
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.CLEANUP_SECRET = 's3cret';
process.env.MEGA_EMAIL = 'test@example.com';
process.env.MEGA_PASSWORD = 'testpass';
const pairRouter = require('../pair');

function fakeRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
  return res;
}
function delReq(number) {
  return { params: { number }, headers: { 'x-cleanup-secret': 's3cret' } };
}
function reset() {
  mongoDeleteCount = 0;
  mongoDeleteError = null;
  megaFiles = [];
  megaDeleteError = null;
}

test('MongoDB delete succeeds but Mega fails: 200 with a Mega warning', async () => {
  reset();
  mongoDeleteCount = 1;
  megaFiles = [new FakeFile('94771234567.json')];
  megaDeleteError = new Error('Mega delete failed');
  const res = fakeRes();
  await routes['DELETE /:number'](delReq('94771234567'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, true);
  assert.equal(res.body.mongoDeleted, 1);
  assert.match(res.body.megaWarning || '', /Mega delete failed/);
});

test('both stores fail: 500', async () => {
  reset();
  mongoDeleteError = new Error('MongoDB down');
  megaFiles = [new FakeFile('94771234567.json')];
  megaDeleteError = new Error('Mega delete failed');
  const res = fakeRes();
  await routes['DELETE /:number'](delReq('94771234567'), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.deleted, false);
  assert.match(res.body.error || '', /MongoDB cleanup failed/);
  assert.match(res.body.error || '', /Mega cleanup failed/);
});

test('neither store has the session but both answer: 200 deleted:false', async () => {
  reset();
  const res = fakeRes();
  await routes['DELETE /:number'](delReq('94771234567'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, false);
});

test('MongoDB down but the Mega file deletes: 200 with a MongoDB warning', async () => {
  reset();
  mongoDeleteError = new Error('MONGODB_URI is not set.');
  megaFiles = [new FakeFile('94771234567.json')];
  const res = fakeRes();
  await routes['DELETE /:number'](delReq('94771234567'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, true);
  assert.equal(res.body.megaDeleted, 1);
  assert.match(res.body.mongoWarning || '', /MONGODB_URI/);
});
