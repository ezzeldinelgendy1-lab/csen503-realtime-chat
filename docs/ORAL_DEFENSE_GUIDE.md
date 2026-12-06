# Oral Defense Guide — Person 3 (Client & UI)

Each answer below is sized for the **1-minute limit**. Read the file mentioned next to each one
so you can open it and point at the code within 30 seconds.

---

## 1. The 30-second overview (memorize this)

> "The client is a mobile web page served by our Node server, so a phone just opens the
> laptop's IP — or scans the QR code. It has three screens: login, chat list, and a chat.
> It talks to the server through one of two transports with the same interface:
> Protocol A, a WebSocket with JSON frames, or Protocol B, HTTP long-polling.
> Every message goes into an outbox until the server ACKs it, so nothing is lost;
> every message has a clientId, so duplicates are dropped; and after a reconnect the
> client asks for everything after the last id it has, so missed messages appear by themselves."

---

## 2. Where everything is (client/)

| File | What to say about it |
|---|---|
| `index.html` | The 3 screens + new-group dialog. Loads `js/app.js` as an ES module. |
| `css/style.css` | Mobile-first layout. `white-space: pre-wrap` keeps line breaks; `dir="auto"` + `unicode-bidi: plaintext` make Arabic display right-to-left. |
| `js/app.js` | The controller: login, rendering, sending, outbox resend, wiring the transport. |
| `js/store.js` | The data: separate chat log per conversation, dedup by clientId, `syncedSeq`, outbox in localStorage, unread counts. |
| `js/transport-ws.js` | Protocol A client: WebSocket, heartbeat watchdog, auto-reconnect, sync. |
| `js/transport-http.js` | Protocol B client: long-poll loop, POST to send, reconnect. |
| `js/api.js` | Normal REST calls: register, login, users, groups. |
| `js/util.js` | Random ids, safe DOM element creation, localStorage helpers. |

---

## 3. The flows you must be able to explain

### Sending a message (`app.js → sendMessage`)
1. Make a payload: `{type:"send", clientId: newId(), to, body, sentAt}`.
2. Show it immediately as **"Sending…"** and put it in the **outbox** (saved in localStorage).
3. `transport.send(payload)`. If we're offline it just returns false — the outbox keeps it.
4. Server stores it, replies **ACK** with the server `id` → `handleAck` → shows **"✓ 35 ms"**
   (the number is the send→ACK round-trip time) and removes it from the outbox.
5. Every 2 s, `resendUnacked()` re-sends anything waiting > 4 s. On reconnect, `flushOutbox()`
   sends everything at once.

### Receiving (`app.js → handleIncoming`, `store.js → addMessage`)
- Messages come **live** (server push / poll answer) or in a **sync** after reconnecting.
- `addMessage` looks up the `clientId`: already have it → **ignore (duplicate)**.
- The message goes into the right chat log: `"u:<other user>"` or `"g:<groupId>"`.
- Sorted by the server's `id`, so everyone sees the same order.

### Airplane mode → back online (the TA tests this many times)
1. Phone goes into airplane mode. The TCP connection is **not closed cleanly** — no FIN packet —
   so the browser may not notice.
2. **Watchdog** (`transport-ws.js → checkAlive`): the server pings every 2 s; if we hear nothing
   for 6 s, we treat the connection as dead and start reconnecting (1 s, 2 s, 4 s, then every 5 s).
3. When Wi-Fi comes back, the browser fires the **`online` event** → we reconnect **immediately**.
4. On connect we send `{type:"sync", since: syncedSeq}`. The server returns every message with
   a higher id → they appear **without touching the app**.
5. Then the transport is "ready" → the outbox is flushed.

### Why `syncedSeq` only moves forward carefully (`app.js → handleIncoming`)
- After a sync: set it to the sync's `maxSeq`.
- Live messages only move it forward **after** the sync finished. Otherwise a live message with id 12
  could arrive before the sync returned 10 and 11, and we would skip them forever.
- ACKs never move it (an ACK for my own message doesn't mean I got everyone else's).

---

## 4. Likely questions and short answers

**Q: How does the phone find and connect to the server?**
A: Phone and laptop are on the same Wi-Fi/hotspot, so they share a subnet. The server listens on
`0.0.0.0:3000`; the phone opens `http://<laptop IP>:3000` (the QR code contains it). The page is
served by our server, then opens a WebSocket to `/ws` on the same host and port.

**Q: Which transport-layer protocol do you use? Why?**
A: TCP, for both protocols — WebSocket and HTTP both run on TCP. TCP gives reliable, in-order
delivery and does the retransmission, so we only handle application-level problems (disconnects).

**Q: What's the difference between your two protocols?**
A: WebSocket: one permanent full-duplex connection; the server pushes the moment a message arrives;
tiny frame headers. HTTP long-polling: the client always asks; the server holds the request up to 5 s
and answers as soon as there is a message; every request carries full HTTP headers, so more overhead
and a bit more latency. Same JSON message format in both.

**Q: How does a message keep special characters (Arabic, quotes, `|`, `\n`)?**
A: The body is a JSON string. `JSON.stringify` escapes quotes and backslashes; `JSON.parse` restores
them exactly. We never split on a separator. Each WebSocket frame holds exactly one JSON object, so
fast messages never merge. On screen we use `textContent` (not HTML) and `white-space: pre-wrap`.

**Q: How do you prevent message loss?**
A: Outbox + ACK. A message leaves the outbox only when the server ACKs, and the server ACKs only after
saving it to the database. No ACK → resend.

**Q: Then how do you prevent duplicates?**
A: Every message has a random `clientId`. The server's database has `UNIQUE(client_id)`, so a resend
is stored once. The client also ignores a `clientId` it already has.

**Q: How do separate chat logs work?**
A: `store.js` keeps a Map of conversations keyed `u:<username>` or `g:<groupId>`. `keyFor(msg)` picks
the key: for a group message it's the group; otherwise it's "the other person".

**Q: Why doesn't a private message show up on a third phone?**
A: The server only delivers to the recipient's connections (and the sender's other devices).
A third phone never receives it, and its sync query only returns messages it sent or received.

**Q: How does the server know a phone disconnected?**
A: WebSocket: ping every 2 s; no answer for 5 s → terminate. HTTP: no poll for 4 s → removed.
Both well within the 10 s the rubric asks for.

**Q: Why web app and not native?**
A: Works on any phone with no install, the server serves it directly, one code base.
Limit: when the browser goes to the background the OS may freeze it — that's why we set a long
auto-lock and the client reconnects when the tab becomes visible again.

**Q: Why `crypto.getRandomValues` and not `crypto.randomUUID`?**
A: `randomUUID` and Web Crypto encryption only exist on HTTPS pages. Our phones use plain
`http://<IP>`, where `getRandomValues` still works.

**Q: Show me where the client reconnects.**
A: `client/js/transport-ws.js` → `checkAlive()` (watchdog), `scheduleRetry()` (backoff),
`onOnline` (immediate), `requestSync()` (catch up).

**Q: Show me where duplicates are dropped on the client.**
A: `client/js/store.js` → `addMessage()`, first lines: `byClientId.get(msg.clientId)`.

**Q: How does the protocol switch work?**
A: Both transports have the same methods (`start`, `stop`, `send`, `ready`) and the same callbacks.
`app.js → startTransport()` stops the old one and creates the other class. No reload, no restart.

**Q: How do you measure latency?**
A: Each message's send→ACK round-trip is shown next to it ("✓ 35 ms"). The **Stats** button in a
chat sends 20 test messages 0.5 s apart and shows samples / average / median / min / max, with a
setup note, ready to copy into the report (`app.js → runLatencyTest`, `computeStats`). It's a round
trip because the two phones' clocks aren't synchronized, so one-way time can't be measured exactly.
The metrics page also shows the WebSocket heartbeat round-trip time.

---

## 5. Questions about other parts (be ready for these too)

- **Message format:** `{type, clientId, to:{kind,id}, body, sentAt}`; stored as `{id, clientId, from, to, kind, body, sentAt, serverTs}`.
- **Passwords:** scrypt hash + random salt, never plain text (`db/auth.js`).
- **Server restart:** messages are in SQLite with `synchronous=FULL`; saved before the ACK.
- **Group message:** stored once; delivered to all members; offline members get it on sync, once.
- **Metrics:** active connections, msgs/s, bytes/s, heartbeat RTT; pushed to `metrics.html` every second via Server-Sent Events.
- **Many clients at once:** Node's event loop with non-blocking sockets — one silent client never blocks others.

---

## 6. Practice routine (do this before the evaluation)

1. Open each client file and explain it out loud in under 1 minute.
2. Have a teammate ask you 5 random questions from section 4 — no notes.
3. Find these within 30 s each: reconnect, dedup, outbox resend, chat-log key, special-character display.
4. Run the airplane-mode test on your own phone and watch the status bar: red "Offline" → green "Online", and the missed messages appear.
