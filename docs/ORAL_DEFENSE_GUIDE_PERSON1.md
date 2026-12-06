# Oral Defense Guide — Person 1 (Server core: network, transport, hub, metrics)

Each answer is sized for the **1-minute limit**. Next to every answer is the file/function to open,
so you can point at the code within 30 seconds.

---

## 1. The 30-second summary (memorize this)

> "I built the server core. One Node.js process listens on `0.0.0.0` port 3000, so it accepts
> connections on every network card of the laptop. At start-up `network.js` finds the laptop's LAN
> IP and prints it with a QR code; phones on the same Wi-Fi or hotspot scan it and join — no config.
> Both of our protocols run on TCP on that one port. Every live client, WebSocket or HTTP, is
> registered in the **hub**, which delivers each message to the right connections, with a try/catch
> per connection so one broken client never affects the others. A heartbeat pings every 2 s and
> removes a silent client after 5 s — that catches airplane mode, which never sends a TCP FIN.
> The **metrics** module counts connections, messages/s, bytes/s and round-trip time, and pushes
> them to the dashboard every second with Server-Sent Events."

---

## 2. My files

| File | What it does (simple words) | Key functions | Why this design |
|---|---|---|---|
| `server/network.js` | Finds the laptop's LAN IPv4 address(es) and makes the join URL + QR code. | `lanAddresses()` lists non-internal IPv4s, sorted by `score()` (Windows hotspot `192.168.137.x` first, iPhone hotspot `172.20.10.x`, then `192.168.x`, `10.x`; virtual adapters like VirtualBox/WSL last). `joinInfo(port)` → URL + QR image for each address. `printJoinInfo(port)` prints URLs + a terminal QR at start-up. | Phones can't guess the laptop's IP, and typing it is slow. A QR code = zero typing, no config on phones. Sorting puts the real Wi-Fi first so the printed QR is the right one. |
| `client/join.html` | Page that shows the QR code big on the laptop screen. | Calls `GET /api/join-info`, shows the first address as a QR + text URL, other addresses in a "details" list. | Easier to scan from a screen than from the terminal; shows backup addresses if the first is wrong. |
| `server/index.js` | Entry point (`npm start`). Builds the app and starts listening. | Serves `client/` as static files; mounts Protocol B (`/api/http`), REST API (`/api`); `http.createServer(app)` + `attachWebSocket(server)` = Protocol A on the **same port**; `server.listen(PORT, '0.0.0.0')`; error middleware; `process.on('uncaughtException' / 'unhandledRejection')`. | One process + one port → phones need only one URL. `0.0.0.0` = reachable from the LAN. Guards keep the server alive if something unexpected throws. |
| `server/hub.js` | The connection manager: "who is connected right now". | `add(conn)`, `remove(connId)` (safe to call twice), `onlineUsers()`, `deliver(usernames, msg)`, `checkPresence()`. Emits `connect`, `disconnect`, `presence`. | Both protocols register the same kind of `Connection` object with a `push(msg)` function, so chat logic never cares which protocol a client uses. One user can have several devices; each gets a copy. |
| `server/metrics.js` | Live statistics. | `messageIn()`, `messagesOut(n)`, `bytesIn/Out(n)`, `rttSample(ms)`, `logEvent(text)`, `snapshot()`, `subscribe(fn)`. Counters in 1-second buckets, rates = sum of last 5 s ÷ 5. `setInterval(..., 1000)` pushes a snapshot every second. | Buckets give a smooth "per second" rate without storing every message. Listening to hub `connect`/`disconnect` sends an update **immediately** when a phone joins or leaves. |
| `client/metrics.html` | Dashboard on the laptop. | `new EventSource('/api/metrics/stream')`; `show(m)` fills the cards, connection table and event list. | SSE = server pushes, page never reloads; `EventSource` reconnects by itself if the server restarts. Uses `textContent` (no HTML injection from usernames). |

The SSE endpoint itself (`GET /api/metrics/stream`) and `GET /api/join-info` live in `server/api.js`
(shared file): they just call my `metrics.subscribe()` / `metrics.snapshot()` and `joinInfo()`.

---

## 3. Topics you must be able to explain

### 3.1 How phones find the server (network & link layer)
- Laptop and phones join the **same Wi-Fi / hotspot** → they get IPs in the **same subnet**
  (e.g. laptop `192.168.100.51`, phones `192.168.100.x`). Same subnet = they talk directly through
  the access point; the IP is turned into a MAC address (ARP) at the link layer. No router/Internet needed.
- Server listens on **`0.0.0.0`** = "every network interface of this laptop". If it listened on
  `127.0.0.1` (localhost) only the laptop itself could connect.
- **Port 3000**: identifies our program on the laptop (IP finds the machine, port finds the program).
  Above 1024 → no admin rights needed. Can be changed with the `PORT` environment variable.
- **QR code** = the URL `http://<LAN IP>:3000`. Phone opens it → gets the web page from our server →
  page opens the WebSocket to the same host and port.
- Two things that can block it: **Windows Firewall** (allow Node.js on *Private* networks) and
  **client isolation** on the hotspot (devices can't reach each other). Both checked before the demo.

### 3.2 TCP and why both protocols use it (transport layer)
- WebSocket and HTTP both run **on top of TCP**. TCP gives: connection set-up (3-way handshake),
  **reliable** delivery (lost segments are retransmitted), **in-order** bytes, flow/congestion control.
- So we never deal with lost or reordered packets ourselves; we only handle what TCP can't:
  a whole connection dying (heartbeat) and app-level loss/duplicates (ACK + clientId, Persons 2–4).
- Both share **one port**: a WebSocket starts as an HTTP request with `Upgrade: websocket` on `/ws`,
  then the same TCP connection becomes a full-duplex message stream.

### 3.3 Many clients at once (event loop, non-blocking sockets)
- Node.js runs our JavaScript on **one thread** with an **event loop**. Sockets are **non-blocking**:
  the OS tells Node "data arrived on socket X", Node runs the handler for X, then goes back to waiting.
- No handler ever waits for a slow client → a **silent phone never delays anyone**. A phone joining
  is just one more event. Each message is handled in milliseconds.
- Each WebSocket client has its own socket, its own heartbeat timer and its own handlers.

### 3.4 The heartbeat (dead-connection detection)
- Problem: in **airplane mode** the phone just disappears — it never sends a TCP **FIN** (close),
  so the server's socket still looks open, and TCP alone may take minutes to notice.
- Protocol A (`protocols/websocket.js`, Person 2's file, uses my hub/metrics): every **2 s** the
  server sends `{type:"ping", t}`; the client answers `{type:"pong", t}`. **Any** frame updates
  `lastHeard`. If nothing for **5 s** → `ws.terminate()` → `close` → `hub.remove()` → count drops.
  Because the check runs every 2 s, removal happens 5–7 s after the phone vanished (< 10 s rubric).
- `pong` also gives the **round-trip time**: `now − t` → `metrics.rttSample()` → dashboard.
- Protocol B (HTTP): no permanent socket, so a client counts as connected while it has a poll open
  or polled within the last **4 s**; a 1-second sweep removes the rest.

### 3.5 One client closing never affects the others
1. **Per-socket cleanup**: each socket's `close` handler clears only *its* heartbeat timer and calls
   `hub.remove(conn.id)` for only *its* connection. `remove()` ignores an id that is already gone.
2. **try/catch in `hub.deliver()`**: if pushing to one connection throws, we log it and continue
   with the next connection. `sendJson` also skips sockets that are not `OPEN`.
3. **`ws.on('error')`** logs socket errors instead of letting them crash the process.
4. **Express error middleware** in `index.js`: a bad request gets a JSON 400/500, server keeps running.
5. **Last guard** in `index.js`: `process.on('uncaughtException')` and `'unhandledRejection'` log the
   error instead of killing the process.

### 3.6 Metrics and how they update live
- Shown on `/metrics.html`: **active connections** (split WebSocket / HTTP), **online users**,
  **messages in /s**, **deliveries out /s**, **throughput** (bytes/s in + out), **average heartbeat
  round-trip**, **total messages** + duplicate resends dropped, **uptime**, a **connections table**
  (user, protocol, IP, connected since, RTT) and the **last 20 connect/disconnect events**.
- Rates: each count goes into the bucket for the current second; the rate = last 5 buckets ÷ 5.
- Live: the page opens **Server-Sent Events** (`EventSource`) — one long HTTP response where the
  server writes `data: <json>\n\n` **every 1 s**, plus **immediately** on connect/disconnect
  (`logEvent → notify`). No reload, no polling from the page.
- Why SSE and not WebSocket for the dashboard? Data only flows server → page, SSE is plain HTTP,
  and the browser reconnects automatically.

---

## 4. Likely TA questions (short answers + where to point)

| # | Question | Short answer | Open |
|---|---|---|---|
| 1 | How does a phone connect to the server? | Same Wi-Fi/hotspot → same subnet. Server listens on `0.0.0.0:3000`. Phone scans the QR with `http://<LAN IP>:3000`, loads the page, then opens a WebSocket on the same host/port. | `server/network.js → printJoinInfo`, `server/index.js → server.listen` |
| 2 | Why `0.0.0.0` and not `localhost`? | `0.0.0.0` = accept on every interface, including Wi-Fi. `localhost` only accepts connections from the laptop itself. | `server/index.js` line `server.listen(PORT, '0.0.0.0', …)` |
| 3 | How do you pick the right IP when the laptop has several? | List all non-internal IPv4, sort: Windows hotspot, iPhone hotspot, `192.168`, `10.`, others; virtual adapters last. The first one is printed as the QR. | `network.js → lanAddresses / score` |
| 4 | Which transport protocol? Why? | TCP for both. Reliable, ordered, retransmits lost segments → we only handle disconnects and app-level ACK/duplicates. | `index.js` header comment |
| 5 | How do two protocols share one port? | WebSocket begins as an HTTP request with an `Upgrade` header on `/ws`; the `ws` library takes over that TCP connection. Everything else is normal HTTP for Express. | `index.js → http.createServer(app)`, `attachWebSocket(server)` |
| 6 | How do you handle many clients at once? | Node event loop + non-blocking sockets: handlers run when data arrives, nothing waits on a slow client. | `index.js` header comment |
| 7 | What happens if a phone goes into airplane mode? | No FIN is sent, so the socket looks open. Heartbeat: ping every 2 s, nothing heard for 5 s → terminate → `hub.remove` → count drops (≈5–7 s). Missed messages wait in the DB for sync. | `protocols/websocket.js → heartbeat`, `hub.js → remove` |
| 8 | Why 2 s and 5 s? | Fast enough to drop a dead phone well inside the 10 s the rubric allows; 5 s = more than 2 missed pings, so one slow pong doesn't kill a healthy phone. | `websocket.js → PING_INTERVAL_MS, DEAD_AFTER_MS` |
| 9 | Show that one client failing doesn't affect others. | try/catch per connection in `deliver`; each socket cleans only itself on `close`; `uncaughtException` guard. | `hub.js → deliver`, `index.js` last lines |
| 10 | What is the hub? | A `Map` of live connections (id → `{username, protocol, remote, push}`). Both protocols register here; chat logic calls `hub.deliver(users, msg)` without knowing the protocol. | `hub.js` |
| 11 | A user is on phone + laptop. Who gets the message? | Every live connection of that user gets a copy (`deliver` loops all connections whose username matches). The sender's other devices too. | `hub.js → deliver` |
| 12 | Which metrics do you show? | Active connections (WS/HTTP), online users, msgs in/s, deliveries out/s, bytes/s, avg heartbeat RTT, totals + duplicates dropped, uptime, connection table, events. | `client/metrics.html`, `metrics.js → snapshot` |
| 13 | How do metrics update live? | Server-Sent Events: server writes one snapshot per second, and instantly on connect/disconnect. `EventSource` in the page, no reload. | `metrics.js → setInterval / notify`, `metrics.html → EventSource` |
| 14 | How is "messages per second" computed? | Counts go into 1-second buckets; rate = sum of the last 5 seconds ÷ 5 (smooth, not jumpy). | `metrics.js → currentBucket, snapshot → rate()` |
| 15 | How is RTT measured? | Server's ping carries its time `t`; client echoes it in pong; RTT = now − t. Average of the last 50 samples. Same clock on both ends → exact. | `websocket.js → case 'pong'`, `metrics.js → rttSample` |
| 16 | What does the firewall / client isolation have to do with it? | Windows Firewall must allow Node.js on Private networks or phones' TCP SYNs are dropped. Client isolation on a hotspot blocks device-to-device traffic, so phones can't reach the laptop. | (setup, report §2) |
| 17 | What if the server throws an error inside a route? | Express error middleware answers JSON 400/500 and the server keeps running. | `index.js → app.use((err, req, res, next) …)` |

---

## 5. Short answers about the other parts (the TA can ask anyone)

- **Message format (Person 2):** JSON `{type:"send", clientId, to:{kind:"user"|"group", id}, body, sentAt}`.
  Stored/delivered: `{id, clientId, from, to, kind, body, sentAt, serverTs}`. `id` = global
  increasing sequence number. (`protocols/message.js`)
- **Special characters:** body is a JSON string; `JSON.stringify`/`JSON.parse` escape and restore
  quotes, `\`, `|`, newlines, Arabic exactly; never split on a separator; one JSON object per
  WebSocket frame → messages never merge or split. Body is not trimmed or changed.
- **Protocol A vs B:** A = WebSocket, one permanent full-duplex connection, server pushes, tiny frame
  headers, heartbeat for liveness. B = HTTP: `POST /api/http/send` (ACK in the response),
  `GET /api/http/poll?since=N` held up to 5 s until a message arrives; full HTTP headers on every
  request → more overhead/latency, but works anywhere plain HTTP works.
- **ACK / no loss:** server **stores the message in SQLite first, then ACKs** (`chat-service.js →
  handleSend`). The client keeps it in an outbox until the ACK, and resends if no ACK.
- **No duplicates:** `client_id` is `UNIQUE` in the DB → a resend is `INSERT OR IGNORE`d, ACKed
  again, **not delivered again** (counted as "duplicate resends dropped"). The client also ignores
  a `clientId` it already has.
- **Offline sync:** client remembers the highest `id` it has; on reconnect it sends
  `sync{since: N}` → server returns every message with `id > N` (`db/messages.js → forUser`).
  Missed messages appear without refresh.
- **Password hashing (Person 4):** `scrypt(password, random 16-byte salt)`; only hash + salt stored;
  compared with `timingSafeEqual`; same error for wrong user or wrong password (`db/auth.js`).
  Login gives a random token saved in the DB → still logged in after restart.
- **Persistence:** SQLite (`node:sqlite`), `synchronous = FULL` → message on disk before the ACK →
  server restart loses nothing (`db/database.js`).
- **Groups:** a group message is stored **once** with `group_id`; delivered to every member's
  connections; offline members get it once through sync (query joins `group_members`).
  `to.kind = "group"` keeps it out of 1-to-1 chats. Creator + at least one other member.
  (`db/groups.js`, `chat-service.js`)

---

## 6. Practice routine
1. Say the 30-second summary out loud until it takes < 40 s.
2. Open each of my 6 files and explain it in under 1 minute.
3. Find within 30 s: `server.listen`, `lanAddresses`, `hub.deliver`, the `uncaughtException` guard,
   the heartbeat in `websocket.js`, `metrics.snapshot`, `EventSource` in `metrics.html`.
4. Run the demo on the real hotspot: scan the QR, put one phone in airplane mode, watch the
   active-connection count drop within ~7 s on `/metrics.html`.
