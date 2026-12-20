'use strict';
// Shared-client tests: mongo.js and settings-store.js must open ONE
// MongoClient between them, and the pair_sessions unique indexes must
// be created once without ever breaking pairing. The mongodb driver
// is stubbed via Module._load; no real MongoDB is needed. node:test
// runs each test file in its own process, so the stub is isolated to
// this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

let clientConstructions = 0;
let failIndex = false;
let indexCalls = [];

class FakeCollection {
  constructor() { this.docs = new Map(); }
  async createIndex(spec, options) {
    if (failIndex) throw new Error('duplicate key error');
    indexCalls.push({ spec, options });
    return 'idx';
  }
  async updateOne(filter, update) {
    const doc = this.docs.get(filter.number) || {};
    Object.assign(doc, update.$set || {});
    this.docs.set(filter.number, doc);
    return { upsertedCount: 1 };
  }
  async findOne() { return null; }
  find() { return { async toArray() { return []; } }; }
  async deleteOne() { return { deletedCount: 0 }; }
}

class FakeMongoClient {
  constructor(uri, options) {
    clientConstructions++;
    this.uri = uri;
    this.collections = new Map();
  }
  async connect() {}
  async close() {}
  db() {
    return {
      collection: (name) => {
        if (!this.collections.has(name)) this.collections.set(name, new FakeCollection());
        return this.collections.get(name);
      }
    };
  }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'mongodb') return { MongoClient: FakeMongoClient };
  return originalLoad.call(this, request, parent, isMain);
};

process.env.MONGODB_URI = 'mongodb://localhost:27017/testdb';
const mongo = require('../mongo');
const settingsStore = require('../settings-store');

test('pair_sessions and settings share one MongoClient', async () => {
  const a = await mongo.getPairSessionsCollection();
  const b = await settingsStore.getSettingsCollection();
  assert.ok(a);
  assert.ok(b);
  assert.equal(clientConstructions, 1, 'a second pool must not be opened');
  // A second call reuses the same collection handles.
  assert.equal(await mongo.getPairSessionsCollection(), a);
  assert.equal(await settingsStore.getSettingsCollection(), b);
});

test('unique indexes on number and token are created exactly once', async () => {
  assert.deepEqual(
    indexCalls.map(c => c.spec),
    [{ number: 1 }, { token: 1 }]
  );
  assert.ok(indexCalls.every(c => c.options && c.options.unique === true));
});

test('an index failure never breaks pairing', async () => {
  // Fresh module state: clear the cache so indexesEnsured resets.
  delete require.cache[require.resolve('../mongo')];
  delete require.cache[require.resolve('../settings-store')];
  failIndex = true;
  indexCalls = [];
  const fresh = require('../mongo');
  const collection = await fresh.getPairSessionsCollection();
  assert.ok(collection, 'the collection must still resolve when index creation fails');
  assert.equal(indexCalls.length, 0, 'no index was recorded');
});
