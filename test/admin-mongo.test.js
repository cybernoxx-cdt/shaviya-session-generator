'use strict';
// Admin panel tests: the session list merges MongoDB pair_sessions
// with old Mega files, and delete removes from both stores. No
// network, no real MongoDB or Mega: express / pino / ./mega / ./mongo
// / ./settings-store are stubbed via Module._load before requiring
// the real admin.js. node:test runs each test file in its own process,
// so the stubs are isolated to this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// ---------- Stubs (mutable per test) ----------
let mongoDocs = [];
let megaFiles = [];
let megaListError = null;
let megaDeleteError = null;
let mongoDeleteError = null;
let mongoDeleteCount = 0;
let megaDeleteCalls = [];
let heartbeatValues = new Map();

const routes = {};
function fakeRouter() {
  // Routes take (middleware, handler): run them in order, with next()
  // advancing to the next handler.
  async function runHandlers(handlers, req, res) {
    let i = 0;
    const next = async () => {
      const handler = handlers[i++];
      if (handler) await handler(req, res, next);
    };
    await next();
  }
  return {
    get(routePath, ...handlers) { routes['GET ' + routePath] = (req, res) => runHandlers(handlers, req, res); },
    delete(routePath, ...handlers) { routes['DELETE ' + routePath] = (req, res) => runHandlers(handlers, req, res); }
  };
}
function fakeExpress() {}
fakeExpress.Router = fakeRouter;

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'express') return fakeExpress;
  if (request === 'pino') return () => ({ info() {}, warn() {}, error() {}, debug() {} });
  if (request === './mega') {
    return {
      listSessionFiles: async () => {
        if (megaListError) throw megaListError;
        return megaFiles;
      },
      deleteByName: async (name) => {
        megaDeleteCalls.push(name);
        if (megaDeleteError) throw megaDeleteError;
        return megaFiles.some(f => f.name === name) ? 1 : 0;
      }
    };
  }
  if (request === './mongo') {
    return {
      listSessions: async () => mongoDocs,
      deleteSessionByNumber: async () => {
        if (mongoDeleteError) throw mongoDeleteError;
        return mongoDeleteCount;
      }
    };
  }
  if (request === './settings-store') {
    return {
      getSettingsCollection: async () => ({
        find: () => ({
          async toArray() {
            return [...heartbeatValues.entries()].map(([key, value]) => ({ key, value }));
          }
        })
      })
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.ADMIN_PASSWORD = 'admin-secret';
const adminRouter = require('../admin');

function fakeRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
  return res;
}
function adminReq(params) {
  return { params: params || {}, headers: { 'x-admin-password': 'admin-secret' } };
}
function reset() {
  mongoDocs = [];
  megaFiles = [];
  megaListError = null;
  megaDeleteError = null;
  mongoDeleteError = null;
  mongoDeleteCount = 0;
  megaDeleteCalls = [];
  heartbeatValues = new Map();
}

// ---------- 1. List merges MongoDB + Mega ----------
test('list merges MongoDB sessions with Mega files, deduping by number', async () => {
  reset();
  const now = new Date();
  mongoDocs = [
    { number: '94771234567', createdAt: now, updatedAt: now },
    { number: '94779998888', createdAt: now, updatedAt: now }
  ];
  megaFiles = [
    { name: '94779998888.json', number: '94779998888', timestamp: 1700000000 },
    { name: '94775554444.json', number: '94775554444', timestamp: 1700000000 }
  ];
  heartbeatValues.set('sessionAlive:94771234567', Date.now());
  const res = fakeRes();
  await routes['GET /api/sessions'](adminReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sessions.length, 3);
  const byNumber = new Map(res.body.sessions.map(s => [s.number, s]));
  assert.equal(byNumber.get('94771234567').source, 'mongo');
  assert.equal(byNumber.get('94779998888').source, 'both');
  assert.equal(byNumber.get('94775554444').source, 'mega');
  assert.equal(byNumber.get('94771234567').active, true, 'fresh heartbeat = active');
  assert.equal(byNumber.get('94779998888').active, false, 'no heartbeat = inactive');
  // No credentials or tokens may ever leak into the panel response.
  assert.equal(JSON.stringify(res.body).includes('noiseKey'), false);
  assert.equal(JSON.stringify(res.body).includes('token'), false);
});

test('list still returns the MongoDB rows when the Mega listing fails', async () => {
  reset();
  const now = new Date();
  mongoDocs = [{ number: '94771234567', createdAt: now, updatedAt: now }];
  megaListError = new Error('Mega login failed');
  const res = fakeRes();
  await routes['GET /api/sessions'](adminReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sessions.length, 1);
  assert.equal(res.body.sessions[0].number, '94771234567');
  assert.match(res.body.megaWarning || '', /Mega login failed/);
});

// ---------- 2. Delete removes from both stores ----------
test('delete removes the MongoDB document and the Mega file', async () => {
  reset();
  mongoDeleteCount = 1;
  megaFiles = [{ name: '94771234567.json', number: '94771234567', timestamp: 1700000000 }];
  const res = fakeRes();
  await routes['DELETE /api/sessions/:number'](adminReq({ number: '94771234567' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, true);
  assert.equal(res.body.mongoDeleted, 1);
  assert.equal(res.body.megaDeleted, true);
  assert.deepEqual(megaDeleteCalls, ['94771234567.json']);
});

test('delete still succeeds when the Mega file cannot be removed', async () => {
  reset();
  mongoDeleteCount = 1;
  megaDeleteError = new Error('Mega delete failed');
  const res = fakeRes();
  await routes['DELETE /api/sessions/:number'](adminReq({ number: '94771234567' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.deleted, true);
  assert.match(res.body.megaWarning || '', /Mega delete failed/);
});

test('delete returns 500 only when both stores fail', async () => {
  reset();
  mongoDeleteError = new Error('MongoDB down');
  megaDeleteError = new Error('Mega down');
  const res = fakeRes();
  await routes['DELETE /api/sessions/:number'](adminReq({ number: '94771234567' }), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.deleted, false);
});

// ---------- 3. Auth ----------
test('list rejects a wrong password and a disabled panel', async () => {
  reset();
  const wrong = fakeRes();
  await routes['GET /api/sessions']({ params: {}, headers: { 'x-admin-password': 'nope' } }, wrong);
  assert.equal(wrong.statusCode, 401);
  delete process.env.ADMIN_PASSWORD;
  delete process.env.CLEANUP_SECRET;
  const disabled = fakeRes();
  await routes['GET /api/sessions'](adminReq(), disabled);
  assert.equal(disabled.statusCode, 503);
  process.env.ADMIN_PASSWORD = 'admin-secret';
});
