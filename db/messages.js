/**
 * db/messages.js — Saving and querying chat messages.
 * Owner: Person 4 (persistent storage)
 *
 * Two ideas make "no loss" and "no duplication" work:
 *  1. id is an increasing sequence number. A client remembers the highest id it has
 *     received; after reconnecting it asks "everything after id N" (see forUser()).
 *  2. client_id is UNIQUE. If the sender re-sends a message (because the ACK got lost),
 *     INSERT OR IGNORE does nothing and we return the row that already exists.
 */
const db = require('./database');

const stmts = {
  insert: db.prepare(`
    INSERT OR IGNORE INTO messages (client_id, sender, recipient, group_id, kind, body, sent_at, server_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  byClientId: db.prepare('SELECT * FROM messages WHERE client_id = ?'),
  // Every message this user may see: 1-to-1 messages they sent or received,
  // plus messages of groups they belong to. Ordered by id = the order the server accepted them.
  forUser: db.prepare(`
    SELECT * FROM messages
    WHERE id > ?
      AND (
        (group_id IS NULL AND (sender = ? OR recipient = ?))
        OR group_id IN (SELECT group_id FROM group_members WHERE username = ?)
      )
    ORDER BY id
    LIMIT ?`),
};

/** Converts a database row into the message object sent on the wire (see protocols/message.js). */
function toWire(row) {
  return {
    id: row.id,
    clientId: row.client_id,
    from: row.sender,
    to: row.group_id != null ? { kind: 'group', id: row.group_id } : { kind: 'user', id: row.recipient },
    kind: row.kind,
    body: row.body,
    sentAt: row.sent_at,
    serverTs: row.server_ts,
  };
}

/**
 * Stores a message. Returns { msg, duplicate }.
 * duplicate = true means we had already stored this client_id (a resend).
 */
function save({ clientId, sender, recipient = null, groupId = null, kind = 'text', body, sentAt }) {
  const result = stmts.insert.run(clientId, sender, recipient, groupId, kind, body, sentAt, Date.now());
  const row = stmts.byClientId.get(clientId);
  if (row.sender !== sender) {
    // Another user already used this client_id: refuse instead of leaking their message.
    throw new Error('client_id collision');
  }
  return { msg: toWire(row), duplicate: result.changes === 0 };
}

/** Messages visible to `username` with id > since. Returns { messages, maxSeq, more }. */
function forUser(username, since, limit = 500) {
  const rows = stmts.forUser.all(since, username, username, username, limit);
  const messages = rows.map(toWire);
  const maxSeq = messages.length ? messages[messages.length - 1].id : since;
  return { messages, maxSeq, more: rows.length === limit };
}

module.exports = { save, forUser };
