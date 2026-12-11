# SHAVIYA Session Generator

A WhatsApp pairing-code session generator built with Node.js, Express, DNUZ Baileys and MEGA.

## Requirements

- Node.js 20+
- A WhatsApp account you own and can link as a companion device
- A dedicated MEGA account for session-file uploads

## Setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env`.
3. Set `MEGA_EMAIL` and `MEGA_PASSWORD` in the hosting provider's environment settings (or local `.env`).
4. Start the service with `npm start`.
5. Open `/pair`, enter your number with its country code, and request a pairing code.
6. In WhatsApp, open **Linked devices → Link a device → Link with phone number instead**.

## WhatsApp inbox delivery

After pairing, the generator sends these items to the linked WhatsApp account:

1. `creds.json` — JSON credentials attachment.
2. `creds.txt` — the same credentials as plain text.
3. `shavi&FILE_ID#FILE_KEY` — the legacy MEGA session ID.
4. A quoted SHAVIYA-XMD success/link-preview message.

The MEGA file contains the credentials JSON expected by the legacy `shavi&` session resolver. The generator does not send the full auth-folder Brotli `SHAVIYA~` payload.

## Security

Treat `creds.json`, `creds.txt`, and the session ID as passwords. Anyone with these files or the session ID may be able to access the linked WhatsApp session. Use a dedicated MEGA account, keep its credentials in environment variables, and never commit `.env` or session files to Git. Revoke the linked device from WhatsApp if session data is exposed.

## Routes

- `GET /` — landing page
- `GET /pair` — pairing interface
- `GET /code?number=COUNTRYCODE...` — request a pairing code
- `GET /healthz` — service health check
