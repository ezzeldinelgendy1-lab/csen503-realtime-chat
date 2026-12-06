/**
 * server/metrics.js — Real-time statistics for monitoring and debugging.
 * Owner: Person 1 (server core)
 *
 * Counters are kept in one-second buckets; rates are averaged over the last 5 seconds.
 * The metrics page (client/metrics.html) receives a fresh snapshot every second over
 * Server-Sent Events, plus immediately whenever a client connects or disconnects.
 */
const hub = require('./hub');

const WINDOW_SECONDS = 5;
const startedAt = Date.now();
const buckets = []; // [{ t, msgsIn, msgsOut, bytesIn, bytesOut }]
const totals = { msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0, duplicatesDropped: 0 };
const rttSamples = []; // last 50 heartbeat round-trip times (ms)
const events = []; // last 20 connection events, newest first
const listeners = new Set();

function currentBucket() {
  const t = Math.floor(Date.now() / 1000);
  let b = buckets[buckets.length - 1];
  if (!b || b.t !== t) {
    b = { t, msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0 };
    buckets.push(b);
    while (buckets.length > WINDOW_SECONDS + 1) buckets.shift();
  }
  return b;
}

function add(field, n = 1) {
  currentBucket()[field] += n;
  totals[field] += n;
}

const metrics = {
  messageIn: () => add('msgsIn'),
  messagesOut: (n) => add('msgsOut', n),
  bytesIn: (n) => add('bytesIn', n),
  bytesOut: (n) => add('bytesOut', n),
  duplicateDropped: () => { totals.duplicatesDropped++; },

  rttSample(ms) {
    rttSamples.push(ms);
    if (rttSamples.length > 50) rttSamples.shift();
  },

  logEvent(text) {
    events.unshift({ at: Date.now(), text });
    if (events.length > 20) events.pop();
    console.log(`[event] ${text}`);
    notify();
  },

  snapshot() {
    const now = Math.floor(Date.now() / 1000);
    const recent = buckets.filter((b) => b.t > now - WINDOW_SECONDS);
    const rate = (field) => +(recent.reduce((s, b) => s + b[field], 0) / WINDOW_SECONDS).toFixed(2);
    const conns = [...hub.connections.values()];
    const avgRtt = rttSamples.length ? rttSamples.reduce((a, b) => a + b, 0) / rttSamples.length : null;

    return {
      at: Date.now(),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      activeConnections: conns.length,
      byProtocol: {
        ws: conns.filter((c) => c.protocol === 'ws').length,
        http: conns.filter((c) => c.protocol === 'http').length,
      },
      onlineUsers: hub.onlineUsers(),
      rates: {
        msgsInPerSec: rate('msgsIn'),
        msgsOutPerSec: rate('msgsOut'),
        bytesInPerSec: rate('bytesIn'),
        bytesOutPerSec: rate('bytesOut'),
      },
      totals: { ...totals },
      avgRttMs: avgRtt == null ? null : +avgRtt.toFixed(1),
      connections: conns.map((c) => ({
        username: c.username,
        protocol: c.protocol,
        remote: c.remote,
        connectedAt: c.connectedAt,
        rttMs: c.rttMs,
      })),
      events: events.slice(),
    };
  },

  /** Registers a callback that gets snapshots; returns an unsubscribe function. */
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

function notify() {
  const snap = metrics.snapshot();
  for (const fn of listeners) fn(snap);
}

// Push a snapshot every second so rates update live even when nothing else happens.
setInterval(() => { if (listeners.size) notify(); }, 1000).unref();

hub.on('connect', (c) =>
  metrics.logEvent(`${c.username} connected via ${c.protocol.toUpperCase()} from ${c.remote} (${hub.connections.size} active)`));
hub.on('disconnect', (c, reason) =>
  metrics.logEvent(`${c.username} disconnected from ${c.protocol.toUpperCase()} — ${reason} (${hub.connections.size} active)`));

module.exports = metrics;
