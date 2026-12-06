/**
 * client/js/transport-ws.js — Client side of PROTOCOL A (WebSocket + JSON).
 * Owner: Person 3 (client)
 *
 * Both transports (this one and transport-http.js) have the same interface, so app.js
 * doesn't care which protocol is used:
 *     start(), stop(), send(payload) -> true if handed to the network, ready (getter)
 *   and they report back through handlers:
 *     onStatus('connecting' | 'online' | 'offline'), onMessages(list, info), onAck(ack),
 *     onNack(nack), onPresence(onlineUsers), onReady(), onAuthError()
 *
 * Reconnect logic (what makes "airplane mode -> back online" work without touching the app)
 *  1. Watchdog: the server pings every 2 s. If we hear NOTHING for 6 s, the connection is
 *     dead even if the browser hasn't noticed (airplane mode doesn't close TCP cleanly),
 *     so we drop it and reconnect.
 *  2. Retry with backoff: 1 s, 2 s, 4 s, then every 5 s.
 *  3. The browser's 'online' event (network came back) and returning to the tab both
 *     trigger an immediate reconnect, so we don't wait for the backoff timer.
 *  4. After every (re)connect we send {type:"sync", since: syncedSeq}; the server answers
 *     with all messages we missed. Only after that are we "ready" and the outbox is flushed.
 */
const DEAD_AFTER_MS = 6000;
const WATCHDOG_EVERY_MS = 1000;
const MAX_BACKOFF_MS = 5000;

export class WsTransport {
  constructor({ token, getSince, handlers }) {
    this.label = 'WebSocket (Protocol A)';
    this.token = token;
    this.getSince = getSince;
    this.h = handlers;
    this.ws = null;
    this.synced = false;
    this.stopped = true;
    this.attempt = 0;
    this.lastHeard = 0;
    this.onOnline = () => this.reconnectNow('network back online');
    this.onVisible = () => {
      if (document.visibilityState === 'visible' && !this.isAlive()) this.reconnectNow('tab visible again');
    };
  }

  get ready() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.synced);
  }

  start() {
    this.stopped = false;
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.watchdog = setInterval(() => this.checkAlive(), WATCHDOG_EVERY_MS);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    clearInterval(this.watchdog);
    clearTimeout(this.retryTimer);
    this.dropSocket();
  }

  /** Sends one chat message. Returns false if we're not connected (it stays in the outbox). */
  send(payload) {
    if (!this.ready) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  // ---------------------------------------------------------------- internals

  connect() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.dropSocket();
    this.synced = false;
    this.h.onStatus('connecting');

    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws?token=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    this.lastHeard = Date.now();

    ws.onopen = () => {
      this.attempt = 0;
      this.lastHeard = Date.now();
      this.requestSync();
    };
    ws.onmessage = (event) => this.onFrame(event.data);
    ws.onclose = (event) => {
      if (ws !== this.ws) return; // an old socket we already replaced
      if (event.code === 4001) return this.h.onAuthError();
      this.scheduleRetry();
    };
    ws.onerror = () => { /* 'close' always follows; handled there */ };
  }

  dropSocket() {
    if (!this.ws) return;
    const old = this.ws;
    this.ws = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch { /* ignore */ }
  }

  scheduleRetry() {
    if (this.stopped) return;
    this.synced = false;
    this.h.onStatus('offline');
    const delay = Math.min(1000 * 2 ** this.attempt, MAX_BACKOFF_MS);
    this.attempt++;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  reconnectNow(reason) {
    if (this.stopped) return;
    // A healthy socket hears a server ping every 2 s; if it did recently, keep it.
    if (this.ready && Date.now() - this.lastHeard < 3000) return;
    console.info(`[ws] reconnecting now: ${reason}`);
    this.attempt = 0;
    this.connect();
  }

  isAlive() {
    return this.ready && Date.now() - this.lastHeard < DEAD_AFTER_MS;
  }

  checkAlive() {
    if (this.stopped || !this.ws) return;
    if (Date.now() - this.lastHeard > DEAD_AFTER_MS) {
      console.warn('[ws] no data from server for 6 s — connection is dead, reconnecting');
      this.dropSocket();
      this.scheduleRetry();
    }
  }

  requestSync() {
    this.ws.send(JSON.stringify({ type: 'sync', since: this.getSince() }));
  }

  onFrame(data) {
    this.lastHeard = Date.now();
    let f;
    try {
      f = JSON.parse(data);
    } catch {
      console.warn('[ws] ignoring malformed frame');
      return;
    }
    switch (f.type) {
      case 'ping':
        this.ws.send(JSON.stringify({ type: 'pong', t: f.t }));
        break;
      case 'sync':
        this.h.onMessages(f.messages, { fromSync: true, maxSeq: f.maxSeq });
        this.h.onPresence(f.online);
        if (f.more) {
          this.requestSync(); // more history waiting: ask for the next page
        } else if (!this.synced) {
          this.synced = true;
          this.h.onStatus('online');
          this.h.onReady();
        }
        break;
      case 'message':
        this.h.onMessages([f.msg], { fromSync: false, synced: this.synced });
        break;
      case 'ack':
        this.h.onAck(f);
        break;
      case 'nack':
        this.h.onNack(f);
        break;
      case 'presence':
        this.h.onPresence(f.online);
        break;
      case 'error':
        if (f.code === 'AUTH') this.h.onAuthError();
        else console.warn('[ws] server error:', f.error);
        break;
      default:
        console.warn('[ws] unknown frame type', f.type);
    }
  }
}
