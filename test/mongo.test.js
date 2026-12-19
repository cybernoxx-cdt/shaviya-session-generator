'use strict';

// Tests for mongo.js — the MongoDB session store that replaced Mega for
// new pairings. All tests use an injected fake collection, so no real
// MongoDB is needed. The one test that exercises the lazy connection
// path expects MONGO_UNAVAILABLE when MONGODB_URI is not set.

const test = require('node:test');
const assert = require('node:assert/strict');
const { saveSession, getSessionByToken, deleteSessionByNumber } = require('../mongo');

delete process.env.MONGODB_URI;

const CREDS = {
  noiseKey: { type: 'Buffer', data: [1, 2, 3] },
  signedIdentityKey: { type: 'Buffer', data: [4, 5, 6] },
  registrationId: 12345
};

// Minimal in-memory stand-in for a MongoDB collection.
class FakeCollection {
  constructor() { this.docs = new Map(); }
  async updateOne(filter, update, options) {
    const key = filter.number;
    const existing = this.docs.get(key);
    const doc = existing ? { ...existing } : {};
    Object.assign(doc, update.$set);
    if (!existing && update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
    this.docs.set(key, doc);
    return { upsertedCount: existing ? 0 : 1, modifiedCount: existing ? 1 : 0 };
  }
  async findOne(filter) {
    for (const doc of this.docs.values()) {
      if (filter.token !== undefined && doc.token === filter.token) return doc;
      if (filter.number !== undefined && doc.number === filter.number) return doc;
    }
    return null;
  }
  async deleteOne(filter) {
    if (!this.docs.has(filter.number)) return { deletedCount: 0 };
    this.docs.delete(filter.number);
    return { deletedCount: 1 };
  }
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
