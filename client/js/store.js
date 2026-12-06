/**
 * client/js/store.js — The client's in-memory chat state.
 * Owner: Person 3 (client)
 *
 * Responsibilities
 *  - Keep a SEPARATE chat log per conversation. Conversation keys:
 *        "u:<username>"  one-to-one chat with that user
 *        "g:<groupId>"   group chat
 *  - Drop duplicates: every message has a clientId; if we already have it, we ignore it.
 *    (A message can arrive twice: once pushed live and once again in a sync after reconnect.)
 *  - syncedSeq: the highest server id we have received without gaps. After a reconnect we
 *    ask the server for everything after it ("sync"), which is how missed messages come back.
 *  - Outbox: messages typed but not yet ACKed by the server. It is saved in localStorage,
 *    so even reloading the page doesn't lose an unsent message. Items leave the outbox only
 *    when the server's ACK arrives.
 *  - Read marks: the last message id seen in each conversation, for unread badges.
 */
import { loadJson, saveJson } from './util.js';

export class ChatStore {
  constructor(me) {
    this.me = me;
    this.conversations = new Map(); // key -> { key, kind, id, messages: [] }
    this.byClientId = new Map(); // clientId -> message (dedup index)
    this.syncedSeq = 0;
    this.users = new Map(); // username -> { username }
    this.groups = new Map(); // groupId -> { id, name, members }
    this.online = new Set();
    this.outboxKey = `outbox:${me}`;
    this.readKey = `read:${me}`;
    this.outbox = loadJson(this.outboxKey, []); // wire payloads waiting for an ACK
    this.readMarks = loadJson(this.readKey, {}); // conversation key -> last read message id

    // Show messages still in the outbox (e.g. typed before a page reload) as "pending".
    for (const p of this.outbox) {
      this.addMessage({ clientId: p.clientId, from: me, to: p.to, body: p.body, sentAt: p.sentAt, kind: 'text', id: null });
    }
  }

  /** Which conversation a message belongs to. */
  keyFor(msg) {
    if (msg.to.kind === 'group') return `g:${msg.to.id}`;
    const other = msg.from === this.me ? msg.to.id : msg.from;
    return `u:${other}`;
  }

  conversation(key) {
    let conv = this.conversations.get(key);
    if (!conv) {
      const [kind, id] = [key.slice(0, 1), key.slice(2)];
      conv = { key, kind: kind === 'g' ? 'group' : 'user', id: kind === 'g' ? Number(id) : id, messages: [] };
      this.conversations.set(key, conv);
    }
    return conv;
  }

  /**
   * Adds a message (from the server or typed locally).
   * Returns 'added', 'updated' (our pending message got its server id) or 'duplicate'.
   */
  addMessage(msg) {
    const existing = this.byClientId.get(msg.clientId);
    if (existing) {
      if (existing.id == null && msg.id != null) {
        existing.id = msg.id;
        existing.serverTs = msg.serverTs;
        existing.status = 'sent';
        this.removeFromOutbox(msg.clientId);
        this.sortConversation(this.keyFor(existing));
        return 'updated';
      }
      return 'duplicate';
    }
    const m = { ...msg, status: msg.id != null ? 'sent' : 'pending' };
    this.byClientId.set(m.clientId, m);
    const key = this.keyFor(m);
    this.conversation(key).messages.push(m);
    this.sortConversation(key);
    return 'added';
  }

  /** Sorted by server id (the server's order); pending messages (no id yet) go last. */
  sortConversation(key) {
    this.conversation(key).messages.sort(
      (a, b) => (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER) || a.sentAt - b.sentAt,
    );
  }

  markAcked(clientId, id, serverTs) {
    const m = this.byClientId.get(clientId);
    if (m) this.addMessage({ ...m, id, serverTs });
    this.removeFromOutbox(clientId);
    return m;
  }

  markFailed(clientId, error) {
    const m = this.byClientId.get(clientId);
    if (m) {
      m.status = 'failed';
      m.error = error;
    }
    this.removeFromOutbox(clientId);
  }

  addToOutbox(payload) {
    this.outbox.push(payload);
    saveJson(this.outboxKey, this.outbox);
  }

  removeFromOutbox(clientId) {
    const before = this.outbox.length;
    this.outbox = this.outbox.filter((p) => p.clientId !== clientId);
    if (this.outbox.length !== before) saveJson(this.outboxKey, this.outbox);
  }

  lastMessage(key) {
    const msgs = this.conversations.get(key)?.messages;
    return msgs && msgs.length ? msgs[msgs.length - 1] : null;
  }

  unreadCount(key) {
    const conv = this.conversations.get(key);
    if (!conv) return 0;
    const mark = this.readMarks[key] || 0;
    return conv.messages.filter((m) => m.id != null && m.id > mark && m.from !== this.me && m.kind !== 'system').length;
  }

  markRead(key) {
    const conv = this.conversations.get(key);
    const lastId = conv ? Math.max(0, ...conv.messages.map((m) => m.id || 0)) : 0;
    if (lastId > (this.readMarks[key] || 0)) {
      this.readMarks[key] = lastId;
      saveJson(this.readKey, this.readMarks);
    }
  }
}
