# How to take the performance measurements

All measurements use the **Stats** button inside a chat (top right). It records the time from
pressing Send until the server's ACK arrives (a round trip: phone → laptop → phone).

## Before you start
- Same laptop, phones and hotspot as the demo. Every phone: auto-lock 10 min.
- `npm start` on the laptop; all 4 phones logged in.
- Keep other apps from downloading (updates, videos) — they add noise.

## Each measurement (one row of a table)
1. Open a chat with another online user.
2. Tap **Stats** → **Reset**.
3. Type the setup in **Setup note** (e.g. `near hotspot, Protocol A, 4 phones`).
4. Tap **Send 20 test messages** and wait for "Done".
5. Long-press the results box → copy → paste into the team chat. Put the numbers in `docs/REPORT_DRAFT.md`.

## Metric 2 (Person 3): near vs far
1. **Near:** phone ~1 m from the hotspot/laptop, Protocol A → run the test.
2. **Far:** walk as far as possible while still connected (another room, through a wall); note the distance → **Reset** → run again.
3. Optional: repeat both with Protocol B (protocol switch on the chat list screen).
4. Explain: far = weaker signal → Wi-Fi drops to a lower data rate and retransmits more frames at the link layer → higher and more variable (larger max) latency.

## Metric 1 (Person 2): Protocol A vs B
Same position, same phones: run with **WebSocket**, switch to **HTTP poll** on the chat list, **Reset**, run again.

## Metric 3 (Person 1 / 4): scalability or group size
Run with 2 phones online, then 4 phones online; then send the test inside a 4-person group.
