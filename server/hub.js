/**
 * server/hub.js — The connection manager: "who is connected right now".
 * Owner: Person 1 (server core)
 *
 * Every live client is registered here as a Connection object, whatever protocol it uses:
 *   { id, username, protocol: 'ws' | 'http', remote, connectedAt, rttMs, push(msg) }
 * push(msg) is protocol specific:
 *   - WebSocket: sends the message down the open socket immediately
 *   - HTTP long-polling: wakes up the waiting poll request so it returns the message
 *
 * One user may have several connections (e.g. phone + laptop browser); each gets a copy.
 * Events: 'connect', 'disconnect', 'presence' (the list of online usernames changed).
 */
const { EventEmitter } = require('events');

class Hub extends EventEmitter {
  constructor() {
    super();
    this.connections = new Map(); // connection id -> Connection
    this.lastPresenceKey = '';
  }

  add(conn) {
    this.connections.set(conn.id, conn);
    this.emit('connect', conn);
    this.checkPresence();
  }

  remove(connId, reason = 'closed') {
    const conn = this.connections.get(connId);
    if (!conn) return; // already removed — removing twice is harmless
    this.connections.delete(connId);
    this.emit('disconnect', conn, reason);
    this.checkPresence();
  }

  /** Sorted list of usernames that have at least one live connection. */
  onlineUsers() {
    return [...new Set([...this.connections.values()].map((c) => c.username))].sort();
  }

  /**
   * Pushes `msg` to every live connection of the given users.
   * A failure on one connection is caught so it can never affect the others.
   * Returns the number of connections it was pushed to.
   */
  deliver(usernames, msg) {
    const targets = new Set(usernames);
    let count = 0;
    for (const conn of this.connections.values()) {
      if (!targets.has(conn.username)) continue;
      try {
        conn.push(msg);
        count++;
      } catch (err) {
        console.warn(`[hub] push to ${conn.username}/${conn.protocol} failed:`, err.message);
      }
    }
    return count;
  }

  checkPresence() {
    const online = this.onlineUsers();
    const key = online.join(',');
    if (key !== this.lastPresenceKey) {
      this.lastPresenceKey = key;
      this.emit('presence', online);
    }
  }
}

// One shared instance for the whole server.
module.exports = new Hub();
