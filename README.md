# SHAVIYA Session Generator

A premium WhatsApp pairing-code session generator built with Node.js, Express and DNUZ Baileys.

## Requirements

- Node.js 20+
- A WhatsApp account that you own and can link as a companion device

## Setup

1. Install dependencies: \`npm install\`
2. Copy \`.env.example\` to \`.env\` if you need custom settings.
3. Start the service: \`npm start\`
4. Open \`/pair\`, enter your number with its country code, and request a pairing code.
5. In WhatsApp, open **Linked devices → Link a device → Link with phone number instead**.
6. After linking completes, the compact session ID is delivered to the same WhatsApp account.

## Session format

The generator creates the \`SHAVIYA~\` compact format consumed by the SHAVIYA-XMD session decoder. It includes \`creds.json\` and all JSON authentication/key files, compressed with Brotli. It does not depend on a public MEGA upload URL.

Treat the session ID as a password. Keep it private, store it only in your own bot configuration, and revoke the linked device from WhatsApp if it is exposed.

## Routes

- \`GET /\` — landing page
- \`GET /pair\` — pairing interface
- \`GET /code?number=COUNTRYCODE...\` — request a pairing code
- \`GET /healthz\` — service health check

## Deploy

Set the platform's \`PORT\` automatically or configure it to \`8000\`. Never upload \`.env\`, session files, or generated credentials to Git.
