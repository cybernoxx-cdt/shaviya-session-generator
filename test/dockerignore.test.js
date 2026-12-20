'use strict';
// The Dockerfile does `COPY . .`, so a .dockerignore is the only
// thing keeping local secrets and live pairing state out of the image.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('.dockerignore excludes secrets, session state and build artifacts', () => {
  const content = fs.readFileSync(path.join(__dirname, '..', '.dockerignore'), 'utf8');
  for (const entry of ['node_modules/', '.env', '.git/', 'temp/', 'session/', 'test/']) {
    assert.ok(content.includes(entry), `.dockerignore must exclude ${entry}`);
  }
  assert.ok(content.includes('!.env.example'), '.env.example must stay includable');
});
