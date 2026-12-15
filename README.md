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

## Admin panel

Open `/admin` to see the paired WhatsApp numbers and turn individual bot sessions on or off — without touching the global auto-start (which stops every session at once).

Set these two variables on Railway first:

- `MONGODB_URI` — the **same MongoDB URI the Zero MD bot uses**. The panel reads and writes the bot's `settings` collection. Without it the admin API answers 503; pairing still works.
- `ADMIN_PASSWORD` — a password only you know. If it is not set, the panel falls back to `CLEANUP_SECRET` (the same secret the `DELETE /code/:number` endpoint uses). If neither is set, the admin API is disabled.

How it works:

- The password is asked once on the page and sent as an `X-Admin-Password` header with every API call. Session data is never shown before the password is entered.
- Each row is one paired number (its `<number>.json` file on Mega). The **Enabled** switch writes `sessionEnabled:<number>` (true/false) to the bot's settings; a missing key means enabled. The bot's Mega discovery skips a number whose key is explicitly false, so that session stays off while the others keep running.
- **Status** shows whether the bot has seen the session alive in the last 5 minutes (the bot writes a `sessionAlive:<number>` heartbeat every 60s while a session is connected). **Show active only** (on by default) hides logged-out or dead sessions; uncheck it to see every paired file.
- The **Mega auto-start** switch at the top writes the global `megaAutoStart` setting. When it is off, no session starts automatically.
- **Delete** removes the number's Mega session file **and** sets `sessionEnabled:<number> = false`, so the bot also stops the session if it is still running. A re-pair clears the flag again, so the number starts enabled.

## Routes

- `GET /` — landing page
- `GET /pair` — pairing interface
- `GET /code?number=COUNTRYCODE...` — request a pairing code
- `GET /healthz` — service health check
