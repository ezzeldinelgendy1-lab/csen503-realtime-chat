# LAN Chat — Real-Time Client-Server Messaging (CSEN 503)

A real-time chat app. One laptop runs the server; every team member's phone is a client
(a mobile web page — nothing to install). All devices are on the same Wi-Fi / hotspot.

- **Protocol A:** WebSocket + JSON frames (one persistent full-duplex connection, server push)
- **Protocol B:** HTTP REST + long-polling (request/response; the server holds a poll open until a message arrives)
- **Extra feature 1:** Registration + persistent storage (SQLite, hashed passwords, full history on any device)
- **Extra feature 2:** Group chat

## How to run

Requirements: **Node.js 22.13 or newer** (uses the built-in `node:sqlite`).

```powershell
npm install
npm start
```

The console prints the phone URL (e.g. `http://192.168.1.6:3000`) and a QR code.

1. Connect the laptop and all phones to the **same Wi-Fi or hotspot**.
2. First run on Windows: when the firewall asks, **allow Node.js on Private networks**.
3. Phones scan the QR code (also at `http://localhost:3000/join.html`) or type the URL.
4. Register, pick Protocol A or B, chat.
5. Open the live metrics on the laptop: `http://localhost:3000/metrics.html`.

Run the automated rubric tests (starts its own server on port 3999 with a temporary database):

```powershell
npm test
```

## Folder structure

| Folder / file | What it does | Owner |
|---|---|---|
| `server/index.js` | Entry point: HTTP server, static files, mounts both protocols | Person 1 |
| `server/hub.js` | Connection manager: who is online, deliver to their connections | Person 1 |
| `server/metrics.js` | Live statistics (connections, msgs/s, bytes/s, RTT) | Person 1 |
| `server/network.js` | Finds the LAN IP, prints the QR code | Person 1 |
| `client/metrics.html`, `client/join.html` | Metrics dashboard, QR join page | Person 1 |
| `protocols/message.js` | The message format + validation (shared by A and B) | Person 2 |
| `protocols/websocket.js` | **Protocol A** server side | Person 2 |
| `protocols/http-longpoll.js` | **Protocol B** server side | Person 2 |
| `server/chat-service.js` | Send → store → deliver → ACK; sync | Person 2 + 4 |
| `client/index.html`, `client/css/` | The mobile UI | Person 3 |
| `client/js/app.js` | UI controller, outbox, resend, rendering | Person 3 |
| `client/js/store.js` | Per-conversation chat logs, dedup, syncedSeq, outbox | Person 3 |
| `client/js/transport-ws.js` | Protocol A client: watchdog + auto-reconnect + sync | Person 3 |
| `client/js/transport-http.js` | Protocol B client: poll loop + reconnect | Person 3 |
| `db/database.js` | SQLite schema | Person 4 |
| `db/auth.js`, `server/auth-middleware.js` | Register / login / tokens (scrypt hashes) | Person 4 |
| `db/messages.js` | Save message (idempotent), query "messages after id N" | Person 4 |
| `db/groups.js` | Groups and members | Person 4 |
| `tests/e2e.js` | Automated rubric scenarios | Everyone |

## Network & transport layer

- Server listens on `0.0.0.0:3000` (all interfaces). Phones use the laptop's LAN IPv4.
- Both protocols run over **TCP** (reliable, ordered byte stream). WebSocket = one long-lived TCP connection per client; HTTP = short requests (kept alive by the browser).
- Node.js is event-driven with non-blocking sockets: many clients at once, a silent client never blocks others.
- **Heartbeat (Protocol A):** server sends `ping` every 2 s, client answers `pong`. No frame for 5 s → server terminates the socket (phone in airplane mode never sends a TCP FIN). Client side: no frame for 6 s → reconnect.
- **Protocol B liveness:** a client counts as connected while it has a poll open or polled in the last 4 s.

## Application layer: message format (both protocols)

```json
{ "type": "send", "clientId": "9f2c…", "to": { "kind": "user", "id": "bob" }, "body": "hi", "sentAt": 1733400000000 }
```

| Field | Meaning |
|---|---|
| `type` | Message type (see tables below) |
| `clientId` | Random id made by the sender. Used for the ACK and to drop duplicates (UNIQUE in the database) |
| `to` | `{kind:"user", id:<username>}` or `{kind:"group", id:<groupId>}` |
| `body` | Text exactly as typed. Encapsulated by JSON — quotes, `\`, `|`, newlines, Arabic are escaped, never split on |
| `sentAt` | Sender's clock (display / latency) |

Stored message (what recipients get): `{ id, clientId, from, to, kind, body, sentAt, serverTs }` — `id` is a global, increasing sequence number.

### Protocol A — WebSocket frames

| Direction | type | Fields | Meaning |
|---|---|---|---|
| C → S | `send` | clientId, to, body, sentAt | send a chat message |
| C → S | `sync` | since | "give me every message with id > since" |
| C → S | `pong` | t | heartbeat answer |
| S → C | `ack` / `nack` | clientId, id, serverTs / error | stored OK / rejected |
| S → C | `message` | msg | live push of a new message |
| S → C | `sync` | messages, maxSeq, more, online | answer to sync |
| S → C | `presence` | online | list of online users changed |
| S → C | `ping` | t | heartbeat |

Rules: one JSON object per WebSocket frame (framing keeps message boundaries). After connecting, the client must `sync` before it is "ready".

### Protocol B — HTTP REST + long-polling

| Request | Response |
|---|---|
| `POST /api/http/send` (body = `send` object) | `200 {type:"ack",...}` or `400 {type:"nack",...}` |
| `GET /api/http/poll?since=N` | `{type:"sync", messages, maxSeq, more, online}` — held up to 5 s if nothing new |

Headers: `Authorization: Bearer <token>`, `X-Client-Id: <tab id>`. Every poll doubles as a sync.

### A vs B — the difference

| | Protocol A (WebSocket) | Protocol B (HTTP long-polling) |
|---|---|---|
| Connection | 1 persistent full-duplex TCP connection | A new HTTP request per poll / send |
| Who starts | Server pushes anytime | Client always asks; server delays the answer |
| Overhead per message | 2–14 bytes WebSocket frame header | Full HTTP headers (hundreds of bytes) each request |
| Disconnect detection | Heartbeat ping/pong | "Stopped polling for 4 s" |
| Strength | Lowest latency, least overhead | Works anywhere plain HTTP works, stateless, simple to debug |

## Reliability: no loss, no duplication, offline sync

1. Client puts each message in an **outbox** (saved in localStorage) and sends it.
2. Server **stores it in SQLite first**, then delivers, then ACKs. Only the ACK removes it from the outbox.
3. No ACK within 4 s, or reconnect → resend. Same `clientId` → database `UNIQUE` ignores it → **no duplicate**.
4. Client remembers `syncedSeq` (highest id received). After reconnecting it asks for `id > syncedSeq` → **missed messages appear by themselves**.
5. Client drops any message whose `clientId` it already has (a message can arrive live *and* in a sync).

## Extra features

**Registration + persistent storage** — passwords hashed with `scrypt` + random salt; login returns a random token stored in `sessions` (survives restarts). All messages in SQLite with `synchronous=FULL`, so a server restart loses nothing. Logging in on another device syncs from id 0 → full history.
*Limits:* no token expiry or logout-everywhere; no HTTPS, so traffic on the LAN is readable.

**Group chat** — `groups` + `group_members` tables. A group message is stored **once**; membership decides who gets it, and each member's sync query includes groups they're in → an offline member gets each missed message exactly once. Group messages carry `to.kind = "group"`, so they never show in one-to-one chats.
*Limits:* members can't be added/removed after creation; if adding were built, a new member would see the group's whole old history (there is no "joined at" date).

## Demo checklist

- Every phone: **auto-lock = Never** (or the longest option), Low Power Mode off. Same laptop / phones / hotspot as the rehearsal.
- Check hotspot **client isolation** is off (phones must reach the laptop).
- `npm start`, open `metrics.html` on the laptop, phones scan the QR code.
