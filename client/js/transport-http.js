/**
 * client/js/transport-http.js — Client side of PROTOCOL B (HTTP REST + long-polling).
 * Owner: Person 3 (client)
 *
 * Same interface as transport-ws.js (see the comment there).
 *
 * How it works
 *  - Receiving: a loop that keeps one GET /api/http/poll?since=<syncedSeq> open at a time.
 *    The server answers as soon as there are new messages (or after 5 s with nothing),
 *    and we immediately send the next poll. Every poll is also a "sync", so after being
 *    offline the first successful poll returns everything we missed.
 *  - Sending: POST /api/http/send with the same JSON as Protocol A; the response is the ACK.
 *  - Offline: if a poll fails we show "offline" and retry with backoff (1, 2, 4, 5 s...).
 *    The browser's 'online' event cancels the wait and polls immediately.
 */
import { newId } from './util.js';

const POLL_TIMEOUT_MS = 12000; // server holds a poll ≤ 5 s; longer than that means the network is dead
const SEND_TIMEOUT_MS = 8000;
const MAX_BACKOFF_MS = 5000;

export class HttpTransport {
  constructor({ token, getSince, handlers }) {
    this.label = 'HTTP long-polling (Protocol B)';
    this.token = token;
    this.getSince = getSince;
    this.h = handlers;
    this.tabId = newId(); // lets the server count this browser tab as one "connection"
    this.isReady = false;
    this.stopped = true;
    this.failures = 0;
    this.onOnline = () => this.kick();
    this.onVisible = () => { if (document.visibilityState === 'visible') this.kick(); };
  }

  get ready() {
    return this.isReady;
  }

  start() {
    this.stopped = false;
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.h.onStatus('connecting');
    this.pollLoop();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.pollAbort?.abort();
    this.wakeSleep?.();
  }

  headers(extra = {}) {
    return { Authorization: `Bearer ${this.token}`, 'X-Client-Id': this.tabId, ...extra };
  }

  /** Sends one chat message via POST. Returns false if offline (it stays in the outbox). */
  send(payload) {
    if (!this.isReady) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    fetch('/api/http/send', {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.type === 'ack') this.h.onAck(data);
        else if (res.status === 400 && data.type === 'nack') this.h.onNack(data);
        else if (res.status === 401) this.h.onAuthError();
        // anything else (500, ...): no ACK -> the outbox retries it later
      })
      .catch(() => { /* network error: no ACK -> the outbox retries it later */ })
      .finally(() => clearTimeout(timer));
    return true;
  }

  // ---------------------------------------------------------------- internals

  async pollLoop() {
    while (!this.stopped) {
      this.pollAbort = new AbortController();
      const timer = setTimeout(() => this.pollAbort.abort(), POLL_TIMEOUT_MS);
      try {
        // Until the first successful poll, don't let the server hold the request: we want to
        // be "online" (and flush the outbox) right away.
        const wait = this.isReady ? '' : '&wait=0';
        const res = await fetch(`/api/http/poll?since=${this.getSince()}${wait}`, {
          headers: this.headers(),
          signal: this.pollAbort.signal,
          cache: 'no-store',
        });
        if (res.status === 401) {
          this.h.onAuthError();
          return;
        }
        if (!res.ok) throw new Error(`poll failed: ${res.status}`);
        const data = await res.json();

        this.failures = 0;
        this.h.onMessages(data.messages, { fromSync: true, maxSeq: data.maxSeq });
        this.h.onPresence(data.online);
        if (!this.isReady) {
          this.isReady = true;
          this.h.onStatus('online');
          this.h.onReady(); // flush the outbox
        }
      } catch {
        if (this.stopped) return;
        if (this.kicked) {
          this.kicked = false; // aborted on purpose by kick(): retry right away
          continue;
        }
        this.isReady = false;
        this.h.onStatus('offline');
        const delay = Math.min(1000 * 2 ** this.failures, MAX_BACKOFF_MS);
        this.failures++;
        await this.sleep(delay);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** Waits `ms`, but wakes up early if kick() is called. */
  sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); resolve(); }
      this.wakeSleep = done;
    });
  }

  /** Network is back (or tab visible): stop waiting and poll immediately. */
  kick() {
    if (this.stopped) return;
    this.failures = 0;
    this.kicked = true;
    this.pollAbort?.abort();
    this.wakeSleep?.();
  }
}
