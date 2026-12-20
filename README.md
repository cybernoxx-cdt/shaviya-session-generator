# SHAVIYA Session Generator

A WhatsApp pairing-code session generator built with Node.js, Express, official Baileys 7.2.1 and MongoDB.

## Requirements

- Node.js 20+
- A WhatsApp account you own and can link as a companion device
- A MongoDB database (the same one the Zero MD bot uses) for session storage

## Setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env`.
3. Set `MONGODB_URI` in the hosting provider's environment settings (or local `.env`) — the same URI the Zero MD bot uses. New pairings save their credentials to the `pair_sessions` collection; without it pairing answers 503.
4. Start the service with `npm start`.
5. Open `/pair`, enter your number with its country code, and request a pairing code.
6. In WhatsApp, open **Linked devices → Link a device → Link with phone number instead**.

## WhatsApp inbox delivery

After pairing, the generator sends these items to the linked WhatsApp account:

1. `creds.json` — JSON credentials attachment.
2. `creds.txt` — the same credentials as plain text.
3. `mongo&<token>` — the MongoDB session ID (one document per number in the `pair_sessions` collection; re-pairing replaces the token, so the old ID stops working).
4. A quoted SHAVIYA-XMD success/link-preview message.

The MongoDB document contains the credentials JSON expected by the bot's `mongo&` session resolver. The generator does not send the full auth-folder Brotli `SHAVIYA~` payload. Old `shavi&` (Mega) session IDs still work in the bot — Mega is kept only for those old sessions.

## Security

Treat `creds.json`, `creds.txt`, and the session ID as passwords. Anyone with these files or the session ID may be able to access the linked WhatsApp session. Anyone with the MongoDB URI can read every stored session — keep it in environment variables, and never commit `.env` or session files to Git. Revoke the linked device from WhatsApp if session data is exposed.

## Admin panel

Open `/admin` to see the paired WhatsApp numbers and which ones are still logged in. There is no per-session on/off switch — the bot no longer starts sessions from Mega, so the panel lists and deletes; a running bot session is stopped by removing its SESSION_ID secret and restarting the bot.

Set these two variables on Railway first:

- `MONGODB_URI` — the **same MongoDB URI the Zero MD bot uses**. The panel reads and writes the bot's `settings` collection. Without it the admin API answers 503; pairing still works.
- `ADMIN_PASSWORD` — a password only you know. If it is not set, the panel falls back to `CLEANUP_SECRET` (the same secret the `DELETE /code/:number` endpoint uses). If neither is set, the admin API is disabled.

How it works:

- The password is asked once on the page and sent as an `X-Admin-Password` header with every API call. Session data is never shown before the password is entered.
- Each row is one paired number: its document in the `pair_sessions` collection (new sessions), its `<number>.json` file on Mega (old sessions), or both. A number in both shows once, with the source noted.
- **Status** shows whether the bot has seen the session alive in the last 5 minutes (the bot writes a `sessionAlive:<number>` heartbeat every 60s while a session is connected). **Show non-logout only** (on by default) hides logged-out or dead sessions; uncheck it to see every paired session.
- **Delete** removes the number's session from MongoDB and its old Mega file if one exists. It does not stop a bot session already running from a GitHub secret — the bot no longer starts sessions from Mega, so there is no auto-start or per-session on/off switch.

## Routes

- `GET /` — landing page
- `GET /pair` — pairing interface
- `GET /qr` — pairing interface, QR tab
- `GET /code?number=COUNTRYCODE...` — request a pairing code (answers 503 when MongoDB session storage is unavailable; warns in the response when the number already has a session, since re-pairing replaces its session ID)
- `GET /code/qr` — QR pairing as a Server-Sent Events stream (the QR session expires 3 minutes after the first code)
- `DELETE /code/:number` — delete a number's session from MongoDB and Mega (header `X-Cleanup-Secret` must equal `CLEANUP_SECRET`; 503 when the secret is not set)
- `GET /admin` — admin panel page
- `GET /admin/api/sessions` — paired sessions with live status (header `X-Admin-Password`)
- `DELETE /admin/api/sessions/:number` — delete a session from MongoDB and Mega
- `GET /healthz` — service health check
