# Oral defense guide — Person 2 (application-layer protocols)

## 30-second summary (say this first)
- We built **two application-layer protocols** that both run the whole chat, on the same server and port 3000:
  - **Protocol A = WebSocket + JSON.** One long-lived TCP connection per phone. Each WebSocket frame carries one JSON object. The server **pushes** messages.
  - **Protocol B = HTTP REST + long-polling.** Sending is `POST /api/http/send`. Receiving is `GET /api/http/poll`, which the server **holds open up to 5 s** and answers the moment a message arrives.
- Both use **the same JSON message format** (`protocols/message.js`) and **the same send/ACK/sync logic** (`server/chat-service.js`), so they behave identically.
- Reliability: the message is **stored in SQLite before the ACK** (no loss). The client **resends until ACKed** (no loss). `clientId` is **UNIQUE** in the database (no duplicates). Each message gets an increasing `id`, and "sync since N" returns everything missed (offline sync).

## My files (open them in under 30 s)
| File | What it does | Key functions / constants |
|---|---|---|
| `protocols/message.js` | Defines the shared JSON message format and checks every incoming `send` | `validateSend(p)`, `MAX_BODY_LENGTH = 4000`, `CLIENT_ID_RE` |
| `protocols/websocket.js` | Protocol A: WebSocket server on `/ws`, frame types, heartbeat, per-socket cleanup | `attachWebSocket(httpServer)`, `ws.sendJson`, `switch (frame.type)`, `PING_INTERVAL_MS = 2000`, `DEAD_AFTER_MS = 5000`, `MAX_FRAME_BYTES = 64 KB` |
| `protocols/http-longpoll.js` | Protocol B: `/send` and `/poll` routes, long-poll hold/wake, HTTP "connected" tracking | `createHttpProtocolRouter()`, `touch(req)`, `router.post('/send')`, `router.get('/poll')`, `HOLD_MS = 5000`, `GONE_AFTER_MS = 4000` |
| `server/chat-service.js` | The protocol-independent rules both protocols call | `handleSend(username, payload)`: validate → authorize → **store** → deliver → return ACK; `sync(username, since)`; `ChatError` (→ NACK); `postGroupSystemMessage` |

Why it is split this way: the **format** (message.js) and the **rules** (chat-service.js) are written once. Each protocol file is only the "transport wrapper" around them, so A and B can't disagree about the format or the rules.

## The message format (every field)
**Client → server (`send`)**: `{ type:"send", clientId, to:{kind, id}, body, sentAt }`
| Field | Meaning |
|---|---|
| `type` | Which kind of message this is (`send`, `sync`, `pong`, …). The receiver `switch`es on it. |
| `clientId` | Random id (8–64 chars, `A-Z a-z 0-9 _ -`) made by the **sender**. Used to match the ACK and to drop duplicates. UNIQUE in the database. |
| `to` | `{kind:"user", id:<username>}` or `{kind:"group", id:<group number>}` |
| `body` | The text **exactly as typed**, 1–4000 characters, never trimmed or escaped by us. |
| `sentAt` | Sender's clock in ms. Used only for display and latency. |

**Server → client (stored message)**: `{ id, clientId, from, to, kind, body, sentAt, serverTs }`
| Field | Meaning |
|---|---|
| `id` | Global increasing sequence number given by the server (SQLite `INTEGER PRIMARY KEY AUTOINCREMENT`, `db/database.js`). Defines the order and is used for "sync since id N". |
| `from` | Sender username (taken from the login token, never from the client's JSON → can't be faked). |
| `kind` | `"text"` or `"system"` (e.g. "alice created the group"). |
| `serverTs` | Server time when it was stored. |

## Protocol A — WebSocket frames (`protocols/websocket.js`)
Connect: `ws://<laptop-ip>:3000/ws?token=<login token>`. Bad token → `error {code:"AUTH"}` and close code `4001`.
| Direction | `type` | Fields | When / meaning |
|---|---|---|---|
| C → S | `send` | `clientId, to, body, sentAt` | Send a chat message |
| C → S | `sync` | `since` | "Give me every message with id > since" (after each connect) |
| C → S | `pong` | `t` | Answer to `ping`. Server computes RTT = now − t (metrics page) |
| S → C | `ack` | `clientId, id, serverTs, duplicate` | Message is **stored**. Client removes it from the outbox |
| S → C | `nack` | `clientId, error` | **Bad request** (empty, too long, unknown user, not a group member). Retrying won't help. |
| S → C | `message` | `msg` | A new message pushed live to the recipient (and to the sender's other devices) |
| S → C | `sync` | `messages, maxSeq, more, online` | Answer to `sync`. `more=true` → ask again (pages of 500) |
| S → C | `presence` | `online` | List of online usernames changed |
| S → C | `ping` | `t` | Heartbeat every 2 s |
| S → C | `error` | `error` (`code`) | Malformed JSON / unknown type / **server problem** → no ACK, so the client retries later |

Rules: one JSON object per frame. Frames > 64 KB are rejected. No frame from a client for 5 s → `ws.terminate()` → removed from the hub (seen ≈ 5–7 s).

## Protocol B — HTTP requests (`protocols/http-longpoll.js`)
Every request: `Authorization: Bearer <token>` and `X-Client-Id: <random id of this browser tab>` (missing → 400).
| Request | Body / query | Response |
|---|---|---|
| `POST /api/http/send` | Same JSON as A's `send` | `200 {type:"ack", clientId, id, serverTs, duplicate}` · `400 {type:"nack", clientId, error}` · `500 {type:"error"}` → client retries |
| `GET /api/http/poll?since=N` | `since` = highest id the client has | `200 {type:"sync", messages, maxSeq, more, online}`. **Held up to 5 s** if nothing new |
| `GET /api/http/poll?since=N&wait=0` | First poll after connecting | Answered immediately (so the client goes "online" and flushes its outbox right away) |

Rules:
- If messages are already waiting → answer at once (this is also the offline sync).
- Otherwise the request is held. `hub.deliver()` calls `conn.push()`, which for HTTP **wakes the waiting poll** → it answers within milliseconds.
- After 5 s with nothing → answer with an empty list. The client immediately sends the next poll.
- A new poll from the same tab releases the older one. A held poll whose client disconnects is cleaned up on `res.on('close')`.
- "Connected" for HTTP = has a poll waiting **or** polled in the last 4 s. Otherwise it is removed from the hub ("stopped polling").

## Encapsulation (why nothing is merged, split or corrupted)
- The body is a **JSON string**. `JSON.stringify` escapes `"` → `\"`, `\` → `\\`, a real newline → `\n`, a real tab → `\t`. `JSON.parse` turns them back exactly.
  - A literally typed backslash-n (two characters `\` `n`) becomes `\\n` on the wire and comes back as `\` `n`. It never turns into a newline.
- `|`, `{}`, `[]` and Arabic need no escaping at all. JSON is UTF-8 text, so Arabic travels as UTF-8 bytes.
- We **never split on a separator** and never edit the body (`validateSend` passes `body` through untouched).
- **Message boundaries:** TCP is a byte stream (it could merge or split). But in A, **WebSocket framing** gives each message a length header, so one `send()` = one frame = one `message` event on the other side. In B, **each HTTP request/response has its own body** (`Content-Length`) and carries one JSON object. So rapid messages are never merged or split.
- Client shows text with `textContent` + `white-space: pre-wrap` (Person 3), so lines and tabs show exactly as typed.

## A vs B (the "difference" point)
| | A — WebSocket | B — HTTP long-polling |
|---|---|---|
| Model | **Push**: server sends whenever it wants | **Request/response**: client must always ask first |
| Connection | One persistent full-duplex TCP connection | A request per send + a poll loop (keep-alive may reuse TCP, but each is a new HTTP request) |
| Per-message overhead | Frame header **2–14 bytes** (2–10 server→client, + 4-byte mask client→server) | Full HTTP headers **hundreds of bytes** per request and per response (method, path, Authorization, X-Client-Id, Content-Type, …) |
| Liveness | ping/pong heartbeat every 2 s, dead after 5 s | No socket to watch: dead = "stopped polling" for 4 s |
| Latency | Lower: just one frame each way | A bit higher: each send is a new HTTP request; receiving costs one poll answer + the next poll |
| Where it works | Needs WebSocket support (all modern browsers) | Works anywhere plain HTTP works (proxies, old clients) |

## Reliability rules (in `server/chat-service.js` → `handleSend`)
- **No loss:** `messages.save()` writes to SQLite **before** we return the ACK. The client keeps every message in an outbox until its ACK arrives and resends unACKed ones every 4 s and on reconnect. If the ACK is lost, the client resends.
- **No duplication:** `client_id` is **UNIQUE**; `INSERT OR IGNORE` does nothing on a resend → `duplicate: true` → we **ACK again but do not deliver again** (`metrics.duplicateDropped()`). The client also drops any `clientId` it already shows.
- **Offline sync:** every message has an increasing `id`. On reconnect, A sends `sync{since:N}` and B polls `?since=N`. `sync()` → `messages.forUser(username, N)` returns every message with id > N (1-to-1 + groups the user is in).
- **ack vs nack vs error:**
  - `ack` = stored, done.
  - `nack` = the **client's** fault (`ChatError`): invalid / unknown user / not a member. Resending won't help, so the client stops and marks it failed.
  - `error` (B: HTTP 500) = **server** problem. No ACK → message stays in the outbox → retried later.
- **Security detail:** `from` comes from the token (`userFromToken` / `requireAuth`), not from the JSON. A user can't send as someone else.

## Likely TA questions (short answers + where to point)
1. **Which two protocols, and are they really different?** A = WebSocket + JSON (push, persistent). B = HTTP REST + long-polling (request/response). Both run the whole chat. HTTP is not just used to load the page. → `protocols/websocket.js`, `protocols/http-longpoll.js`
2. **Show me the message format.** → top comment of `protocols/message.js`, then `validateSend`.
3. **Why don't special characters break anything?** JSON escapes/unescapes them, and we never split on a separator or change `body`. → `message.js` line "body is passed through untouched"
4. **How do you know two quick messages aren't merged?** WebSocket frames have a length, and each HTTP request has its own body. One message = one frame/request. → `ws.sendJson`, `router.post('/send')`
5. **What is long-polling? Isn't that slow?** The server holds the GET for up to 5 s and answers **as soon as** a message arrives (`push` wakes `s.waiter`). Real time, no busy polling. → `router.get('/poll')`, `HOLD_MS`
6. **What if the ACK is lost?** The client resends the same `clientId`. The DB ignores it (UNIQUE). The server ACKs again and doesn't deliver twice. → `chat-service.js` `if (duplicate)`
7. **Why store before ACK?** If we ACKed first and crashed, the client would forget a message that was never saved = loss. → `handleSend` order
8. **Difference between nack and error?** nack = bad request, don't retry. error = server problem, retry. → `websocket.js` `case 'send'`
9. **How does a phone in airplane mode get its messages?** On reconnect it asks `sync since N` (A) or polls `?since=N` (B). The server returns all ids > N. → `chat-service.js` `sync()`
10. **How do you detect a dead WebSocket client?** Ping every 2 s; no frame for 5 s → `terminate()` → `close` → `hub.remove`. → heartbeat block in `websocket.js`
11. **And a dead HTTP client?** No socket. If it has no waiting poll and hasn't polled for 4 s, it's removed. → `setInterval` in `http-longpoll.js`
12. **Why is overhead bigger in B?** Every HTTP request and response repeats headers (hundreds of bytes). A WebSocket frame header is 2–14 bytes.
13. **Can a user fake the sender?** No. `from` = username from the login token, not from the JSON.
14. **What does the `id` field give you?** Total order + "since N" sync. `clientId` is for ACK/dedup, `id` is for ordering/sync.
15. **Why one shared `chat-service.js`?** So both protocols apply the exact same rules (store-before-ACK, dedup, groups). Only the transport differs.
16. **How do you switch protocol?** On the login screen pick Protocol A/B, or use the WebSocket / HTTP poll switch on the chat list. No server restart, both run at once.

## Other parts (anyone can be asked)
- **LAN connection (P1):** server listens on `0.0.0.0:3000`. `server/network.js` picks the laptop's Wi-Fi/hotspot IPv4 and prints it + a QR code (`/join.html`). Phones are on the same subnet. Firewall allows Node on private networks; hotspot client isolation off.
- **Many clients (P1):** Node.js event loop with non-blocking sockets. A silent client never blocks others. `server/hub.js` keeps every live connection, and `deliver()` try/catches each push.
- **Closed sockets (P1):** per-socket cleanup on `close`; Express error handler; `uncaughtException` guard → server never crashes.
- **Metrics (P1):** `/metrics.html`, live via Server-Sent Events every 1 s: active connections (per protocol), messages/s, bytes/s, heartbeat RTT, duplicates dropped. → `server/metrics.js`
- **Client reconnect (P3):** watchdog (no data 6 s → dead), backoff 1→2→4→5 s, browser `online` event → reconnect now, then sync. Outbox in localStorage with resend every 4 s. → `client/js/transport-ws.js`, `transport-http.js`, `app.js`
- **Passwords (P4):** never stored in plain text. **scrypt** with a random per-user salt (Node `crypto`), compared with `timingSafeEqual`. Wrong password → rejected. → `db/auth.js`
- **Storage (P4):** SQLite `data/chat.db` (users, sessions, messages, groups, group_members). Survives restart. → `db/database.js`, `db/messages.js`
- **Groups (P4):** stored **once** with `group_id`; members from `group_members`. Offline members get each missed one once via sync. 1-to-1 sync requires `group_id IS NULL` → never in 1-to-1 chats. → `db/groups.js`, `server/api.js`
