/**
 * protocols/websocket.js — PROTOCOL A: WebSocket + JSON frames.
 * Owner: Person 2 (protocols)
 *
 * How it works
 *  - The client opens ONE long-lived connection:  ws://<laptop-ip>:3000/ws?token=<token>
 *    (WebSocket starts as an HTTP request, then "upgrades" to a full-duplex TCP stream.)
 *  - Each WebSocket frame carries exactly one JSON object, so message boundaries are
 *    kept by WebSocket framing: rapid messages are never merged or split.
 *  - The server can PUSH messages at any time — no polling.
 *
 * Frames (field "type"):
 *   client -> server   send {clientId,to,body,sentAt} | sync {since} | pong {t}
 *   server -> client   ack {clientId,id,serverTs} | nack {clientId,error} | message {msg}
 *                      sync {messages,maxSeq,more,online} | presence {online} | ping {t} | error {error}
 *
 * Heartbeat: every 2 s the server sends {type:"ping", t}. The client answers {type:"pong", t}.
 *  - pong gives us the round-trip time (shown on the metrics page)
 *  - if nothing arrives from a client for 5 s (e.g. phone in airplane mode — the TCP
 *    connection never gets a proper close), we terminate the socket and remove the client.
 */
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const hub = require('../server/hub');
const metrics = require('../server/metrics');
const chat = require('../server/chat-service');
const { userFromToken } = require('../db/auth');

const PING_INTERVAL_MS = 2000;
const DEAD_AFTER_MS = 5000;
const MAX_FRAME_BYTES = 64 * 1024;

function attachWebSocket(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: MAX_FRAME_BYTES });

  // Tell every WebSocket client when someone comes online / goes offline.
  hub.on('presence', (online) => {
    for (const ws of wss.clients) if (ws.sendJson) ws.sendJson({ type: 'presence', online });
  });

  wss.on('connection', (ws, req) => {
    const token = new URL(req.url, 'http://localhost').searchParams.get('token');
    const username = userFromToken(token);
    if (!username) {
      ws.send(JSON.stringify({ type: 'error', code: 'AUTH', error: 'Not logged in' }));
      ws.close(4001, 'unauthorized');
      return;
    }

    ws.sendJson = (obj) => {
      if (ws.readyState !== ws.OPEN) return;
      const data = JSON.stringify(obj);
      ws.send(data);
      metrics.bytesOut(Buffer.byteLength(data));
    };

    const conn = {
      id: crypto.randomUUID(),
      username,
      protocol: 'ws',
      remote: req.socket.remoteAddress,
      connectedAt: Date.now(),
      rttMs: null,
      push: (msg) => ws.sendJson({ type: 'message', msg }),
    };
    hub.add(conn);

    // ---- heartbeat ----
    let lastHeard = Date.now();
    const heartbeat = setInterval(() => {
      if (Date.now() - lastHeard > DEAD_AFTER_MS) {
        ws.terminate(); // triggers 'close' below
        return;
      }
      ws.sendJson({ type: 'ping', t: Date.now() });
    }, PING_INTERVAL_MS);

    // ---- incoming frames ----
    ws.on('message', (data) => {
      lastHeard = Date.now(); // any frame proves the client is alive
      metrics.bytesIn(data.length);

      let frame;
      try {
        frame = JSON.parse(data.toString('utf8'));
      } catch {
        ws.sendJson({ type: 'error', error: 'Malformed JSON frame' });
        return;
      }

      switch (frame.type) {
        case 'send':
          try {
            ws.sendJson({ type: 'ack', ...chat.handleSend(username, frame) });
          } catch (err) {
            if (err instanceof chat.ChatError) {
              ws.sendJson({ type: 'nack', clientId: frame.clientId, error: err.message });
            } else {
              // Server-side problem: no ACK, so the client will retry later.
              console.error('[ws] send failed:', err);
              ws.sendJson({ type: 'error', error: 'Server error, will retry' });
            }
          }
          break;

        case 'sync': {
          const result = chat.sync(username, frame.since);
          ws.sendJson({ type: 'sync', ...result, online: hub.onlineUsers() });
          break;
        }

        case 'pong':
          if (typeof frame.t === 'number') {
            conn.rttMs = Date.now() - frame.t;
            metrics.rttSample(conn.rttMs);
          }
          break;

        default:
          ws.sendJson({ type: 'error', error: `Unknown frame type: ${frame.type}` });
      }
    });

    // ---- closing: clean up ONLY this client; others are untouched ----
    ws.on('close', () => {
      clearInterval(heartbeat);
      hub.remove(conn.id, 'socket closed');
    });
    ws.on('error', (err) => console.warn(`[ws] ${username}: ${err.message}`)); // 'close' always follows
  });

  return wss;
}

module.exports = { attachWebSocket };
