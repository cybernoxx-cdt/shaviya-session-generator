'use strict';

// Tests for mongo.js — the MongoDB session store that replaced Mega for
// new pairings. All tests use an injected fake collection, so no real
// MongoDB is needed. The one test that exercises the lazy connection
// path expects MONGO_UNAVAILABLE when MONGODB_URI is not set.

const test = require('node:test');
const assert = require('node:assert/strict');
const { saveSession, getSessionByToken, getSessionByNumber, listSessions, deleteSessionByNumber } = require('../mongo');

delete process.env.MONGODB_URI;

const CREDS = {
  noiseKey: { type: 'Buffer', data: [1, 2, 3] },
  signedIdentityKey: { type: 'Buffer', data: [4, 5, 6] },
  registrationId: 12345,
  registered: true,
  me: { id: '94771234567@s.whatsapp.net', name: '~' }
};

// Minimal in-memory stand-in for a MongoDB collection.
class FakeCollection {
  constructor() {
    this.docs = new Map();
    this.indexCalls = [];
    this.failIndex = false;
  }
  async createIndex(spec, options) {
    if (this.failIndex) throw new Error('duplicate key error');
    this.indexCalls.push({ spec, options });
    return 'idx';
  }
  async updateOne(filter, update, options) {
    const key = filter.number;
    const existing = this.docs.get(key);
    const doc = existing ? { ...existing } : {};
    Object.assign(doc, update.$set);
    if (!existing && update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
    this.docs.set(key, doc);
    return { upsertedCount: existing ? 0 : 1, modifiedCount: existing ? 1 : 0 };
  }
  async findOne(filter, options) {
    for (const doc of this.docs.values()) {
      if (filter.token !== undefined && doc.token === filter.token) return project(doc, options);
      if (filter.number !== undefined && doc.number === filter.number) return project(doc, options);
    }
    return null;
  }
  find(filter, options) {
    const docs = [...this.docs.values()].map(d => project(d, options));
    return { async toArray() { return docs; } };
  }
  async deleteOne(filter) {
    if (!this.docs.has(filter.number)) return { deletedCount: 0 };
    this.docs.delete(filter.number);
    return { deletedCount: 1 };
  }
}

function project(doc, options) {
  if (!options || !options.projection) return doc;
  const out = {};
  for (const [key, include] of Object.entries(options.projection)) {
    if (include && key in doc) out[key] = doc[key];
  }
  return out;
}

test('saveSession returns a 32-char token and stores the doc', async () => {
  const collection = new FakeCollection();
  const token = await saveSession('94771234567', CREDS, { collection });
  assert.equal(typeof token, 'string');
  assert.equal(token.length, 32);
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  const doc = await getSessionByToken(token, { collection });
  assert.ok(doc);
  assert.equal(doc.number, '94771234567');
  assert.deepEqual(doc.creds, CREDS);
  assert.ok(doc.createdAt instanceof Date);
  assert.ok(doc.updatedAt instanceof Date);
});

test('re-pairing the same number replaces the token', async () => {
  const collection = new FakeCollection();
  const first = await saveSession('94771234567', CREDS, { collection });
  const second = await saveSession('94771234567', CREDS, { collection });
  assert.notEqual(first, second);
  assert.equal(await getSessionByToken(first, { collection }), null);
  assert.ok(await getSessionByToken(second, { collection }));
  assert.equal(collection.docs.size, 1);
});

test('saveSession rejects invalid creds and an empty number', async () => {
  const collection = new FakeCollection();
  await assert.rejects(saveSession('94771234567', { noiseKey: {} }, { collection }), /incomplete or invalid/);
  await assert.rejects(saveSession('94771234567', null, { collection }), /incomplete or invalid/);
  await assert.rejects(saveSession('', CREDS, { collection }), /phone number is required/);
});

test('saveSession rejects creds from a link that never finished registering', async () => {
  const collection = new FakeCollection();
  const unregistered = { ...CREDS, registered: false };
  await assert.rejects(saveSession('94771234567', unregistered, { collection }), /did not finish registering/);
  const noIdentity = { ...CREDS };
  delete noIdentity.me;
  await assert.rejects(saveSession('94771234567', noIdentity, { collection }), /could not be identified/);
  // The bot refuses registered===false, so the store must never mint
  // an ID for it — and nothing may be written for the number.
  assert.equal(collection.docs.size, 0);
});

test('getSessionByNumber finds a stored session without leaking creds or the token', async () => {
  const collection = new FakeCollection();
  assert.equal(await getSessionByNumber('94771234567', { collection }), null);
  await saveSession('94771234567', CREDS, { collection });
  const found = await getSessionByNumber('94771234567', { collection });
  assert.ok(found);
  assert.equal(found.number, '94771234567');
  assert.equal(found.creds, undefined);
  assert.equal(found.token, undefined);
  assert.ok(found.updatedAt instanceof Date);
  assert.equal(await getSessionByNumber('', { collection }), null);
});

test('listSessions returns every stored number sorted, without creds or tokens', async () => {
  const collection = new FakeCollection();
  await saveSession('94779998888', CREDS, { collection });
  await saveSession('94771234567', CREDS, { collection });
  const list = await listSessions({ collection });
  assert.deepEqual(list.map(d => d.number), ['94771234567', '94779998888']);
  for (const d of list) {
    assert.equal(d.creds, undefined);
    assert.equal(d.token, undefined);
  }
});

test('getSessionByToken returns null for unknown or empty tokens', async () => {
  const collection = new FakeCollection();
  assert.equal(await getSessionByToken('no-such-token', { collection }), null);
  assert.equal(await getSessionByToken('', { collection }), null);
});

test('deleteSessionByNumber removes the doc', async () => {
  const collection = new FakeCollection();
  await saveSession('94771234567', CREDS, { collection });
  assert.equal(await deleteSessionByNumber('94771234567', { collection }), 1);
  assert.equal(await deleteSessionByNumber('94771234567', { collection }), 0);
  assert.equal(await deleteSessionByNumber('', { collection }), 0);
});

test('saveSession without MONGODB_URI throws MONGO_UNAVAILABLE', async () => {
  let caught = null;
  try {
    await saveSession('94771234567', CREDS);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'expected an error');
  assert.equal(caught.code, 'MONGO_UNAVAILABLE');
  assert.match(caught.message, /MONGODB_URI is not set/);
});
