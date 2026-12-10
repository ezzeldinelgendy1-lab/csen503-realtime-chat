# LAN Chat — Real-Time Client-Server Messaging (CSEN 503)

**Team:** Sameh Mohamed (64‑10170) · Mohamed Hisham (64‑12335) · Ezzeldin Elgendy (64‑27834) · Ziad Medhat (64‑20382)  
**Repo:** https://github.com/ezzeldinelgendy1-lab/csen503-realtime-chat

## 1. Architecture
- One laptop runs a Node.js server; each phone opens a mobile web page served by that server (no install).
- Two application-layer protocols for chat, both on TCP: **A = WebSocket + JSON**, **B = HTTP REST + long-polling**.
- SQLite stores users, sessions, groups and every message.
- Code split by responsibility: `server/` (core), `protocols/` (A and B), `client/` (UI), `db/` (storage).

## 2. Network & link layer
- Laptop and phones on the same Wi-Fi/hotspot → same IPv4 subnet → direct delivery through the access point (no router, no Internet).
- Server listens on `0.0.0.0:3000` (all interfaces; `localhost` would refuse phones). Port changeable with `PORT`.
- `server/network.js` lists the laptop's non-internal IPv4s, best first: Windows hotspot `192.168.137.x` → iPhone hotspot `172.20.10.x` → `192.168.x` → `10.x`; virtual adapters (VirtualBox, WSL, Hyper-V…) last.
- Server prints that URL + a terminal QR code; `/join.html` shows the same QR → phones join by scanning, no config on phones.
- Checked before the demo: hotspot client isolation off, Windows Firewall allows Node.js on private networks.

## 3. Transport layer
- TCP for both protocols: reliable, ordered byte stream; TCP handles retransmission of lost segments.
- One port for everything: WebSocket starts as an HTTP `Upgrade` on `/ws`, then uses the same TCP connection full-duplex.
- Node.js event loop + non-blocking sockets → many simultaneous clients; a silent client blocks no one.
- **Connection hub** (`server/hub.js`): every live client (WS or HTTP) registered with a `push()`; one user may have several devices, each gets a copy.
- **Dead-connection detection:** airplane mode sends no TCP FIN, so sockets look open.
  - A: server `ping` every 2 s; no frame for 5 s → socket terminated, count drops (≈5–7 s).
  - B: client counted while it has a poll open or polled within 4 s.
- **Closed socket never affects others:** per-socket cleanup on `close`; try/catch per connection in `hub.deliver()`; Express error handler; `uncaughtException` guard.
- **Metrics** (`/metrics.html`, Server-Sent Events every 1 s + instantly on connect/disconnect): active connections (per protocol), online users, messages/s in, deliveries/s out, bytes/s (5 s average), heartbeat RTT, total messages, duplicates dropped, connection list, recent events.

## 4. Application layer — message format & protocols
- **One JSON format for both protocols** (`protocols/message.js`); both call the same rules in `server/chat-service.js`.
  - Send: `{type:"send", clientId, to:{kind:"user"|"group", id}, body, sentAt}`.
  - `type` = message kind · `clientId` = random sender id (8–64 chars) for ACK matching and dedup · `to` = username or group id · `body` = text exactly as typed, 1–4000 chars · `sentAt` = sender clock (display/latency).
  - Stored/delivered: `{id, clientId, from, to, kind, body, sentAt, serverTs}` · `id` = global increasing sequence number (order + sync) · `from` = taken from the login token, not the JSON · `kind` = `text`/`system` · `serverTs` = time stored.
- **Encapsulation:** body travels as a JSON string → `"`, `\`, `|`, braces, real and literally typed `\n`/`\t`, Arabic (UTF-8) are escaped and restored exactly; never split on a separator; one message = one WebSocket frame or one HTTP body → never merged or split.
- **Rules (both):** stored in SQLite **before** the ACK; client resends until ACKed; `clientId` UNIQUE → a resend is ACKed (`duplicate:true`) but not stored or delivered twice; `ack` = stored, `nack` = invalid request (no retry), `error` = server problem (client retries); sync = every message with `id > since`.
- **Protocol A — WebSocket + JSON** (`protocols/websocket.js`): `ws://<ip>:3000/ws?token=…`, one persistent full-duplex connection, one JSON object per frame (max 64 KB).
  - C→S: `send` · `sync{since}` · `pong{t}`.
  - S→C: `ack{clientId,id,serverTs}` · `nack{clientId,error}` · `message{msg}` (live push) · `sync{messages,maxSeq,more,online}` · `presence{online}` · `ping{t}` · `error{error}`.
  - Heartbeat: `ping` every 2 s, `pong` gives RTT; no frame for 5 s → socket terminated.
- **Protocol B — HTTP REST + long-polling** (`protocols/http-longpoll.js`): headers `Authorization: Bearer <token>`, `X-Client-Id: <tab id>`.
  - `POST /api/http/send` (same JSON as A) → `200 ack` / `400 nack` / `500 error`.
  - `GET /api/http/poll?since=N` → `{type:"sync", messages, maxSeq, more, online}`; answered at once if messages are waiting (= offline sync), else **held ≤ 5 s** and woken the moment a message arrives; client re-polls immediately. `&wait=0` = answer now (first poll).
  - "Connected" = poll waiting or polled within the last 4 s.
- **A vs B:**
  - Push (server sends any time) vs request/response (client must ask).
  - One persistent connection vs a new HTTP request per send and per poll.
  - Overhead: 2–14 B frame header vs hundreds of bytes of HTTP headers per request/response.
  - Liveness: ping/pong heartbeat vs "stopped polling".
  - Latency: A lower; B adds a request per message. B works wherever plain HTTP works.

## 5. Client design & reliability
- **Screens:** login (choose protocol) → chat list (users + groups, online dot, unread badge) → chat.
- **Distinct chat logs:** messages kept per conversation key `u:<user>` / `g:<groupId>`, ordered by server `id`.
- **Same interface for both protocols:** `transport-ws.js` and `transport-http.js` expose `start/stop/send/ready` → protocol switch in the app without reload or server restart.
- **No loss — outbox + ACK:** each message saved in an outbox (localStorage) and shown "Sending…"; removed only when the server's ACK arrives; unACKed messages resent every 4 s and on reconnect.
- **No duplication:** client drops any `clientId` it already has (a message can arrive live and in a sync).
- **Offline sync without refresh:**
  - Watchdog: no data for 6 s → connection treated as dead → reconnect with backoff 1 → 2 → 4 → 5 s.
  - Browser `online` event / tab visible again → reconnect immediately.
  - After connecting the client sends `sync{since: syncedSeq}` → server returns every missed message.
  - `syncedSeq` advances only from completed syncs (live messages count only after the sync) → no gaps.
- **Display:** text via `textContent` (never HTML), `white-space: pre-wrap` keeps line breaks, `dir="auto"` for Arabic.
- **Measurement tool:** every sent message shows its send→ACK time; *Stats* panel runs a 20-message test.
- **Limits:** a backgrounded mobile browser may be paused by the OS (reconnects when visible again); outbox is per browser, not per account; the whole chat is redrawn on every update, so long chats get slower (Metric 3).

## 6. Additional features
**Registration & persistent storage** (`db/auth.js`, `db/messages.js`, `db/database.js`, `server/auth-middleware.js`)
- Does: register/login (wrong password rejected); full history on any device; nothing lost when the server restarts. Data in one SQLite file, `data/chat.db` (`node:sqlite`).
- How: password never stored, only `scrypt(password, random per-user salt)`; checked with `timingSafeEqual`, same error for unknown user and wrong password.
- How: login → random token saved in the `sessions` table → still logged in after a restart; sent as `Authorization: Bearer` (REST, B) or `?token=` (WebSocket).
- **Main design decision:** message written to SQLite (`synchronous=FULL`) **before** the ACK; `client_id UNIQUE` + `INSERT OR IGNORE` → a resend is ACKed but never stored or delivered twice.
- How: every message gets an increasing `id`; a client asks for "messages after id N" → missed messages after offline, whole history (id > 0) on a new device.
- Limits: tokens never expire (log out only forgets the token on the phone); no HTTPS, so passwords and messages are readable on the LAN; no limit on login attempts.

**Group chat** (`db/groups.js`, `server/api.js`)
- Does: create a named group with any registered users; every member gets each message; an offline member gets each missed message exactly once later.
- **Main design decision:** a group message is stored **once** (`group_id` set), not one copy per member; live delivery and sync both use `group_members`.
- How: only members can post; group created in one transaction; a "created the group" system message tells members, even offline ones, that the group exists.
- How: group messages carry `to.kind = "group"` and 1-to-1 sync requires `group_id IS NULL` → never shown in 1-to-1 chats.
- Limits: members fixed at creation (no add, remove or leave; users are added without consent); if adding were built, new members would see all old history (no "joined at" date).

## 7. Performance evaluation
Latency = send→ACK round-trip measured on the sending phone (Stats panel), 20 messages per run, 0.5 s apart, 17–18 bytes of text each. All runs on home Wi-Fi (5 GHz), iPhone 13 sending. The timer also includes the phone redrawing the open chat, which grows with the chat's length (found in Metric 3), so chat length is stated for each run.

**Metric 1 — Protocol A vs B** — 2 clients (iPhone 13 at 1 m, laptop browser receiving), laptop plugged in; run order A, B, B, A (chat length 108, 128, 148, 168), so slow changes in the Wi-Fi or chat length affect both protocols equally.

| Protocol | Samples | Avg (ms) | Median | Min | Max |
|---|---|---|---|---|---|
| A (WebSocket), runs 1 + 2 | 40 | 52.1 | 50 | 31 | 71 |
| B (HTTP long-poll), runs 1 + 2 | 40 | 65.8 | 67 | 33 | 73 |
- A was about 14 ms (21%) faster on average. Run averages: A 46.8 and 57.5, B 64.6 and 67.0; both A runs beat both B runs, though the last A run (longest chat) was higher than the first.
- Likely cause: B sends a full HTTP request with headers per message, which the server parses and authenticates each time; A sends a small frame on an open, already authenticated connection.
- Test conditions can matter more than the protocol: an earlier run (20 samples each, laptop on battery) gave A 142.8 and B 118.8 ms. A was about 4× slower than in Metric 2 at 1 m, so we repeated the test; the cause was not identified.

**Metric 2 — Distance to the Wi-Fi access point** — Protocol A, 2 clients (laptop browser receiving); only the phone moved; chat length 8, 28, 48.

| Phone position | Samples | Avg (ms) | Median | Min | Max |
|---|---|---|---|---|---|
| 1 m | 20 | 34.8 | 35 | 25 | 55 |
| 3 m | 20 | 31.9 | 31.5 | 20 | 64 |
| 12 m, 3 walls, 1 signal bar | 20 | 61.5 | 38 | 25 | 483 |
- 1 m vs 3 m: no meaningful difference; the 2.9 ms gap is smaller than the normal variation between messages.
- 12 m: the median rose only slightly (35 → 38 ms), but one message took 483 ms and pulled the average up (39.4 ms without it).
- Likely cause: a weak signal loses more frames, so Wi-Fi (and, if that fails, TCP) must retransmit. Distance mainly made latency less predictable; no message was lost.

**Metric 3 — Number of clients, group vs 1-to-1** *(additional-feature comparison)* — Protocol A, iPhone 13 at 1 m sending, laptop plugged in. Only one phone was available, so the extra clients were laptop browser tabs: 5 tabs of user `laptop` + 1 private window (`thirduser`). Runs in time order:

| Run | Clients | Chat length | Avg (ms) | Median | Min | Max |
|---|---|---|---|---|---|---|
| 1-to-1 (laptop) | 2 | 208 | 63.8 | 65 | 27 | 70 |
| 1-to-1 (laptop, 5 tabs) | 6 | 228 | 68.2 | 67.5 | 55 | 82 |
| Group of 3 | 7 | 1 | 18.6 | 18 | 14 | 23 |
| 1-to-1 (laptop) | 2 | 248 | 70.7 | 71 | 54 | 77 |
| Group of 3, repeat | 7 | 21 | 23.9 | 24 | 17 | 28 |
| 1-to-1 (laptop), repeat | 7 | 268 | 73.6 | 73 | 62 | 80 |
| 1-to-1 (thirduser, new chat) | 7 | 0 | 19.9 | 20 | 15 | 25 |
- 20 samples per run (140 in total).
- **Number of clients:** no visible effect. Going back from 6 to 2 clients did not lower the time (68.2 → 70.7 ms); the 1-to-1 averages rose with every run as that chat grew (208 → 268 messages).
- **Group vs 1-to-1:** the same once chat length is equal: a new 1-to-1 chat (19.9 ms) was as fast as the group (18.6 / 23.9 ms). The long 1-to-1 chat was the slow one.
- **Cause (from the client code):** the timer starts before the phone redraws the whole chat, and the server's copy of the message reaches the phone just before the ACK, causing a second full redraw. More messages on screen → longer redraws → about 0.2 ms extra per message. Forwarding to 6 connections costs the server far less than 1 ms.
- **Conclusion:** with a few clients on a LAN, the bottleneck was the phone's UI, not the network or the server. Fix: redraw only the changed message. Limit: the extra clients were on the laptop, so they added no Wi-Fi traffic.

## 8. How to run
`npm install` → `npm start` → phones scan the QR code → open `/metrics.html` on the laptop. Tests: `npm test`.
