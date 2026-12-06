# Oral Defense Guide — Person 4 (Storage, registration and group chat)

Each answer is sized for the **1-minute limit**. Next to each answer is the file/function to open,
so you can point at the code within 30 seconds. Line numbers are for the files as committed.

---

## 1. The 30-second summary (memorize this)

> "I built storage, registration and group chat. Everything is saved in one SQLite file,
> `data/chat.db`, using Node's built-in `node:sqlite`, so there is nothing to install.
> Passwords are never stored: I store `scrypt(password, random salt)` and compare with
> `timingSafeEqual`. Login gives a random token that is saved in the database, so users stay logged
> in after a server restart. Every message is written to disk with `synchronous = FULL` **before**
> the server sends the ACK, so an ACKed message can't be lost. `client_id` is UNIQUE and I insert
> with `INSERT OR IGNORE`, so a resend never creates a duplicate. Each message gets an increasing
> `id`; a client asks for "everything after id N", which gives both offline sync and full history on
> a new device. A group message is stored **once**; who sees it is decided by `group_members`."

---

## 2. My files

| File | What it does (simple words) | Key functions | Why this design |
|---|---|---|---|
| `db/database.js` | Opens `data/chat.db` and creates the 5 tables + 3 indexes. | Runs once on `require`; exports the `db` object. `PRAGMA journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON` (lines 25–27). | One file, no database server, built into Node 22.13+. `FULL` = safe on disk before ACK. WAL = readers don't block the writer. |
| `db/messages.js` | Saves messages and finds the ones a user may see. | `save()` (line 49): `INSERT OR IGNORE`, then reads the row back → `{msg, duplicate}`. `forUser(username, since, limit=500)` (line 60) → `{messages, maxSeq, more}`. `toWire()` turns a row into the JSON object sent to phones. | `id` = sequence number for sync; `client_id` UNIQUE = no duplicates. One query serves 1-to-1 and groups. |
| `db/auth.js` | Registration, login, tokens. | `register()` (line 37), `login()` (line 48), `hashPassword()` (line 33), `userFromToken()` (line 64), `userExists()`, `listUsers()`, `normalizeUsername()`. | scrypt + salt, constant-time compare, same error message, tokens in the DB. |
| `server/auth-middleware.js` | Express check "is this request logged in?". | `requireAuth()`: reads `Authorization: Bearer <token>`, calls `userFromToken()`, sets `req.username`, else **401**. | Every protected route reuses one check. |
| `db/groups.js` | Creates groups and answers "who is in this group?". | `createGroup()` (line 27, one transaction), `isMember()`, `membersOf()`, `groupsFor()`. | Membership lives in its own table; messages are stored once. |
| `server/api.js` | REST endpoints that are not chat messages. | `POST /api/register` (400 on error), `POST /api/login` (401 on error), `GET /api/me`, `GET /api/users` (with online flag), `GET/POST /api/groups`; plus Person 1's `/metrics`, `/metrics/stream`, `/join-info`. | Accounts and groups work the same for Protocol A and B (both clients call this REST API). |

Who calls my code: `server/chat-service.js` (Person 2) calls `messages.save()` / `forUser()`,
`groups.isMember()` / `membersOf()`; `protocols/websocket.js` calls my `userFromToken()` for the
`?token=` on the WebSocket URL; `protocols/http-longpoll.js` uses my `requireAuth`.

---

## 3. The database (5 tables)

| Table | Columns | Meaning |
|---|---|---|
| `users` | `username` (PRIMARY KEY), `password_hash`, `salt`, `created_at` | One row per account. Username stored in lower case. |
| `sessions` | `token` (PRIMARY KEY), `username` → users, `created_at` | One row per login. A phone sends its token; we look it up here. |
| `groups` | `id` (AUTOINCREMENT), `name`, `created_by` → users, `created_at` | One row per group. |
| `group_members` | `group_id` → groups, `username` → users, PRIMARY KEY (`group_id`, `username`) | Who is in which group. The composite key stops a user being added twice. |
| `messages` | `id` (AUTOINCREMENT), `client_id` (UNIQUE), `sender`, `recipient` (1-to-1 only), `group_id` (group only), `kind` (`text`/`system`), `body`, `sent_at` (phone clock), `server_ts` (server clock) | **One row per message**, also for groups. Exactly one of `recipient` / `group_id` is set. |

Indexes: `(recipient, id)`, `(sender, id)`, `(group_id, id)` → the "messages after id N" query stays fast.

**Why `messages.id` is an increasing sequence number:** the server gives every accepted message the
next number (1, 2, 3 …). A phone only has to remember **the highest id it has**. After any disconnect
it asks "give me everything with id > N". No clocks are compared (phone clocks differ), and no message
in between can be skipped, because ids only go up and are assigned in the order the server stored them.

---

## 4. Topics you must be able to explain

### 4.1 Password hashing (`db/auth.js` lines 33–61)
- `salt = crypto.randomBytes(16)` → a new random salt **per user**.
- Stored: `scryptSync(password, salt, 64)` as hex. The password itself is never stored.
- **scrypt** is deliberately slow and memory-hard → guessing millions of passwords is expensive.
- **Salt** → two users with the same password get different hashes; precomputed tables are useless.
- **Login:** hash the typed password with the user's salt and compare with `crypto.timingSafeEqual`,
  which takes the same time whether the first or the last byte differs → no timing leak.
- **Same error** `"Wrong username or password"` for an unknown user and for a wrong password →
  an attacker can't find out which usernames exist.
- Rules: username 2–20 of `a-z 0-9 _`, case-insensitive (`normalizeUsername`); password ≥ 4 chars.

### 4.2 Login tokens (`db/auth.js` lines 58–68, `server/auth-middleware.js`)
- After a correct login: `token = randomBytes(24)` → 48 hex chars, saved in `sessions`.
- The phone keeps it (localStorage) and sends it on every request:
  - REST and Protocol B: header `Authorization: Bearer <token>` → `requireAuth`.
  - Protocol A: `ws://<laptop>:3000/ws?token=<token>` (browsers can't set headers on a WebSocket) → `userFromToken()`.
- Because tokens are in the database, not in server memory, a **server restart doesn't log anyone out**.
- `register()` ends with `login()` → a new user is logged in at once.

### 4.3 Saved before the ACK → no loss on restart
- Order in `chat-service.handleSend()`: validate → `messages.save()` → deliver → return the ACK.
- `synchronous = FULL`: SQLite waits until the data is really on the disk before `save()` returns.
- So: **ACK received ⇒ message is on disk**. Server crashes or restarts afterwards → still there.
- If the server dies **before** the ACK, the phone never got an ACK → it resends from its outbox (Person 3).

### 4.4 `client_id` UNIQUE + `INSERT OR IGNORE` → no duplicates (`db/messages.js` lines 14–16, 49–57)
- The phone makes a random `clientId` for each message and reuses it when resending.
- Resend after a lost ACK → `INSERT OR IGNORE` does nothing (UNIQUE), `result.changes === 0` →
  `duplicate = true` → the server ACKs again but **does not deliver again**.
- Safety check: if another user already used that `client_id`, `save()` throws instead of returning
  someone else's message.

### 4.5 `forUser` — offline sync and full history (`db/messages.js` lines 20–28, 60–65)
```sql
SELECT * FROM messages WHERE id > ?
  AND ( (group_id IS NULL AND (sender = ? OR recipient = ?))
        OR group_id IN (SELECT group_id FROM group_members WHERE username = ?) )
ORDER BY id LIMIT ?
```
- **Offline sync:** after reconnecting the phone sends `since = <highest id it has>` → gets exactly the missed messages.
- **New device:** a fresh login has `since = 0` → gets the **whole history** of that user.
- Max 500 per answer; `more = true` → Protocol A asks for the next page at once; Protocol B's next poll
  starts after `maxSeq` and is answered immediately while messages are waiting.
- Also returns the user's own sent messages → their other devices see them too.

### 4.6 Group design decision (`db/groups.js`, `chat-service.handleSend`)
- A group message is stored **once**, with `group_id` set and `recipient` empty — not one copy per member.
- Live delivery: `hub.deliver(groups.membersOf(id), msg)` → every online member's devices.
- Offline members: their next `forUser` query includes it through `group_members` → they get it
  **exactly once** (once in the DB, and the client also drops a `clientId` it already has).
- Only members can post: `isMember()` check → otherwise NACK "You are not a member of this group".
- `createGroup()` runs in **one transaction** (BEGIN/COMMIT, ROLLBACK on error) → never a group without its members.
  Creator is always a member; at least one other member; name 1–40 chars; every member must exist.

### 4.7 Group messages never in 1-to-1 chats
- On the wire a group message has `to: { kind: "group", id }`, a 1-to-1 message `to: { kind: "user", id }` (`toWire()`).
- The client files messages by conversation key `g:<id>` or `u:<name>` → they can't mix.
- In the DB the 1-to-1 part of the query requires `group_id IS NULL`.

### 4.8 The "created the group" system message (`server/api.js` lines 56–66)
- After `createGroup()`, the server posts a message with `kind = 'system'`:
  *"alice created the group "team""*.
- It is a normal stored message → online members get it live, **offline members get it in their next sync**.
- When the client receives a message for a group it doesn't know, it reloads `GET /api/groups` →
  the new group appears in its list without a refresh. Without this message an offline member would
  not learn about the group until someone wrote in it.

### 4.9 Known limits (say these honestly)
- **Tokens never expire.** Log out only deletes the token on the phone; the server keeps it valid.
- **No HTTPS:** passwords and messages cross the Wi-Fi as plain HTTP/WebSocket → readable on the LAN.
- **Membership fixed after creation:** no add / remove / leave, no admin. Anyone can put any registered user in a group.
- **If members could be added**, they would see the *whole* old history (sync uses current membership) — we have no "joined at" column.
- No limit on login attempts (password guessing is only slowed by scrypt).
- One SQLite file on one laptop: no backup or replication.

---

## 5. Likely TA questions (short answers + where to point)

| # | Question | Short answer | Open |
|---|---|---|---|
| 1 | Where are passwords stored and how? | `users.password_hash` = scrypt(password, per-user random salt). Never the password. | `db/auth.js` `hashPassword()`, `register()` |
| 2 | Why a salt? | Same password → different hash; precomputed tables don't work. | `db/auth.js` line 43 |
| 3 | Why `timingSafeEqual`? | Normal compare stops at the first different byte → timing reveals how close a guess is. | `db/auth.js` line 56 |
| 4 | Why the same error for wrong user / wrong password? | Attacker can't learn which usernames exist. | `db/auth.js` lines 51–56 |
| 5 | How does the server know who sent a request? | Token → `sessions` table → username. Header `Bearer` or `?token=` on the WebSocket. | `server/auth-middleware.js`, `userFromToken()` |
| 6 | Why are users still logged in after a restart? | Tokens are stored in SQLite, not in memory. | `db/database.js` sessions table |
| 7 | Restart the server: why is no accepted message lost? | Saved with `synchronous=FULL` before the ACK. No ACK → client resends. | `chat-service.handleSend()`, `database.js` line 26 |
| 8 | How do you prevent duplicates? | `client_id UNIQUE` + `INSERT OR IGNORE`; duplicate → ACK again, no second delivery. | `db/messages.js` `save()` |
| 9 | How does an offline phone get missed messages? | Remembers highest id N → asks "id > N" → `forUser()`. | `db/messages.js` `forUser()` |
| 10 | How does a second device get the full history? | Fresh login = since 0 → all messages the user may see, in pages of 500. | same |
| 11 | Why `id` and not timestamps for sync? | Phone clocks differ; ids are assigned by the server in order, never skipped. | `database.js` line 56 |
| 12 | Group message: one copy or one per member? | One row with `group_id`; members come from `group_members`. | `db/groups.js` header, `chat-service.handleSend()` |
| 13 | Offline group member gets each message exactly once — why? | Stored once, picked up once by the id>N query; client also drops known `clientId`s. | `forUser()` query |
| 14 | Why don't group messages appear in 1-to-1 chats? | `to.kind = "group"` vs `"user"`; 1-to-1 query requires `group_id IS NULL`. | `toWire()` |
| 15 | Why the "created the group" message? | Offline members learn about the group in their next sync; client reloads groups. | `server/api.js` POST /groups |
| 16 | Why `node:sqlite` / SQLite? | Built into Node 22.13+, one file, no server, transactions + UNIQUE constraints for free. | `db/database.js` lines 5, 17 |
| 17 | What if two members create groups at the same time? | Each `createGroup()` is its own transaction; Node runs one at a time → both succeed with different ids. | `db/groups.js` line 36 |
| 18 | Known limits? | Tokens never expire, no HTTPS, fixed membership, no login rate limit, single DB file. | section 4.9 |

---

## 6. Other parts (the TA can ask anyone anything)

- **LAN connection (Person 1):** laptop + phones on the same Wi-Fi/hotspot = same subnet. Server listens on
  `0.0.0.0:3000` (all interfaces); `network.js` finds the LAN IP and prints a QR code; phones scan it.
  Firewall must allow Node on private networks; hotspot client isolation must be off.
- **Heartbeat (Person 1/2):** airplane mode sends no TCP FIN, so the socket looks open. Protocol A: server
  sends `ping` every 2 s, client answers `pong`; nothing heard for 5 s → socket terminated, hub removes it.
  Protocol B: a client counts as connected while it has a poll open or polled within 4 s.
- **Metrics (Person 1):** `/metrics.html`, pushed every second with Server-Sent Events: active connections,
  online users, messages/s, deliveries/s, bytes/s, heartbeat RTT, total messages, duplicates dropped.
- **Message format (Person 2):** JSON `{type:"send", clientId, to:{kind,id}, body, sentAt}`; stored form adds
  `id, from, kind, serverTs`. JSON escapes quotes, `\`, newlines, Arabic → arrives exactly as typed; one message
  per WebSocket frame → never merged or split.
- **Protocol A vs B (Person 2):** A = one persistent full-duplex WebSocket, server pushes instantly, small frame
  headers, heartbeat. B = HTTP: `POST /api/http/send` (ACK in the response) + `GET /api/http/poll?since=N` held up to
  5 s (long-polling), full HTTP headers on every request → higher latency, but works anywhere plain HTTP works.
  Both call the same `chat-service` and my database → identical behaviour.
- **Client reconnect (Person 3):** outbox in localStorage, message removed only when its ACK arrives, unACKed resent
  every 4 s and on reconnect. Watchdog: no data for 6 s → reconnect with backoff 1→2→4→5 s; `online` event / tab
  visible → reconnect at once; after connecting it sends `sync{since}` (my `forUser`).
