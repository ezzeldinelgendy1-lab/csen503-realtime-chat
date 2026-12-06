/**
 * protocols/http-longpoll.js — PROTOCOL B: HTTP REST + long-polling.
 * Owner: Person 2 (protocols)
 *
 * How it works (request / response, the client always asks first):
 *   POST /api/http/send          body = the same "send" JSON as Protocol A   -> 200 {type:"ack",...} or 400 {type:"nack",...}
 *   GET  /api/http/poll?since=N  -> {type:"sync", messages, maxSeq, more, online}
 *        (&wait=0 = answer immediately; the client uses it for its first poll after connecting)
 *
 * Long-polling: if there are no new messages, the server does NOT answer straight away.
 * It holds the request open for up to 5 s. When a message for this user arrives, the
 * waiting request is answered immediately — so delivery is still real time.
 * After every answer the client immediately sends the next poll.
 *
 * Headers: Authorization: Bearer <token>, X-Client-Id: <random id of this browser tab>
 *
 * "Connected" for HTTP: there is no permanent socket, so a client counts as connected while
 * it has a poll waiting or polled within the last 4 s. Otherwise it is removed from the hub.
 */
const express = require('express');
const hub = require('../server/hub');
const metrics = require('../server/metrics');
const chat = require('../server/chat-service');
const { requireAuth } = require('../server/auth-middleware');

const HOLD_MS = 5000;
const GONE_AFTER_MS = 4000;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const sessions = new Map(); // `${username}:${clientId}` -> { conn, waiter, lastActivity }

/** Finds or creates the HTTP "session" for this browser tab and marks it active. */
function touch(req) {
  const clientId = req.get('x-client-id');
  const key = `${req.username}:${clientId}`;
  let s = sessions.get(key);
  if (!s) {
    s = { waiter: null, lastActivity: Date.now() };
    s.conn = {
      id: `http:${key}`,
      username: req.username,
      protocol: 'http',
      remote: req.socket.remoteAddress,
      connectedAt: Date.now(),
      rttMs: null,
      push: () => { if (s.waiter) s.waiter(); }, // wake the waiting poll
    };
    sessions.set(key, s);
    hub.add(s.conn);
  }
  s.lastActivity = Date.now();
  return s;
}

// Wake every waiting poll when presence changes, so HTTP clients see who is online.
hub.on('presence', () => {
  for (const s of sessions.values()) if (s.waiter) s.waiter();
});

// Remove HTTP clients that stopped polling (closed tab, airplane mode, ...).
setInterval(() => {
  const now = Date.now();
  for (const [key, s] of sessions) {
    if (!s.waiter && now - s.lastActivity > GONE_AFTER_MS) {
      sessions.delete(key);
      hub.remove(s.conn.id, 'stopped polling');
    }
  }
}, 1000).unref();

function createHttpProtocolRouter() {
  const router = express.Router();

  router.use(requireAuth);
  router.use((req, res, next) => {
    if (!CLIENT_ID_RE.test(req.get('x-client-id') || '')) {
      return res.status(400).json({ type: 'error', error: 'Missing X-Client-Id header' });
    }
    // Count bytes for the metrics page.
    metrics.bytesIn(Number(req.get('content-length')) || 0);
    res.on('finish', () => metrics.bytesOut(Number(res.getHeader('content-length')) || 0));
    next();
  });

  router.post('/send', (req, res) => {
    touch(req);
    try {
      res.json({ type: 'ack', ...chat.handleSend(req.username, req.body) });
    } catch (err) {
      if (err instanceof chat.ChatError) {
        res.status(400).json({ type: 'nack', clientId: req.body && req.body.clientId, error: err.message });
      } else {
        console.error('[http] send failed:', err);
        res.status(500).json({ type: 'error', error: 'Server error, will retry' });
      }
    }
  });

  router.get('/poll', (req, res) => {
    const s = touch(req);
    const since = req.query.since;
    const answer = () => {
      const result = chat.sync(req.username, since);
      res.json({ type: 'sync', ...result, online: hub.onlineUsers() });
    };

    // Answer immediately if new messages are waiting (this is also the "sync after reconnect"),
    // or if the client asked not to wait (?wait=0, its first poll after connecting).
    if (req.query.wait === '0' || chat.sync(req.username, since).messages.length > 0) return answer();

    // Otherwise hold the request open until a message arrives or HOLD_MS passes.
    if (s.waiter) s.waiter(); // release an older poll from the same tab, if any
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (s.waiter === finish) s.waiter = null;
      s.lastActivity = Date.now();
      if (!res.writableEnded && !res.destroyed) answer();
    };
    const timer = setTimeout(finish, HOLD_MS);
    s.waiter = finish;

    // Client went away while we were holding the request.
    res.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (s.waiter === finish) s.waiter = null;
      s.lastActivity = Date.now();
    });
  });

  return router;
}

module.exports = { createHttpProtocolRouter };
