'use strict';

// Shared lazy MongoDB settings store for the SHAVIYA session generator.
//
// The Zero MD bot and this site share one MongoDB `settings` collection.
// The only key the admin panel reads now is:
//   sessionAlive:<digits>    number, Date.now() ms of the last heartbeat
//                            the bot writes every 60s while a session is
//                            connected (used for the Active status)
//
// The connection is opened lazily on first use and reused, so a missing
// MONGODB_URI never breaks the pairing routes. Errors carry code
// 'MONGO_UNAVAILABLE' when the URI is missing, the driver is not
// installed, or the connection fails — callers answer 503 for that.
//
// The MongoClient is shared with mongo.js (one pool to the same
// cluster): getMongoClient() there is the single place a connection is
// made, and this module only picks the `settings` collection from it.

const { getMongoClient } = require('./mongo');

const SETTINGS_COLLECTION = 'settings';

let settingsCollection = null;

// Lazy MongoDB connection: reused across requests, never opened at
// require time. Throws an error with code 'MONGO_UNAVAILABLE' when
// MONGODB_URI is missing, the driver is not installed, or the
// connection fails.
async function getSettingsCollection() {
  if (settingsCollection) return settingsCollection;
  const client = await getMongoClient();
  settingsCollection = client.db().collection(SETTINGS_COLLECTION);
  return settingsCollection;
}

module.exports = { getSettingsCollection };
