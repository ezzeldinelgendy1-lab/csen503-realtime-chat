/**
 * protocols/message.js — The message format shared by BOTH application-layer protocols.
 * Owner: Person 2 (protocols)
 *
 * A chat message is a JSON object. JSON gives us safe encapsulation for free:
 * quotes, backslashes, |, braces, Arabic text, real newlines and a literally typed "\n"
 * are all escaped by JSON.stringify and restored exactly by JSON.parse.
 * We never split the body on a separator character.
 *
 * Client -> server ("send"):
 *   { type: "send", clientId: "9f2c...", to: { kind: "user", id: "bob" }, body: "hi", sentAt: 1733400000000 }
 *     clientId  random id made by the sender; used for ACKs and to drop duplicates
 *     to        { kind: "user", id: <username> }  or  { kind: "group", id: <group id> }
 *     body      the text exactly as typed (1..4000 characters)
 *     sentAt    sender's clock in ms (only used for display / latency)
 *
 * Server -> client (stored message, what recipients receive):
 *   { id, clientId, from, to, kind, body, sentAt, serverTs }
 *     id        global sequence number assigned by the server (increasing)
 *     kind      "text" or "system"
 *     serverTs  server time when the message was stored
 *
 * Message types used by Protocol A (WebSocket frames, field "type"):
 *   client -> server : send | sync | pong
 *   server -> client : ack | nack | message | sync | presence | ping | error
 * Protocol B (HTTP) carries the same objects in request / response bodies.
 */

const MAX_BODY_LENGTH = 4000;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Validates a "send" payload. Returns { ok: true, value } or { ok: false, error }. */
function validateSend(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Message must be a JSON object' };
  if (typeof p.clientId !== 'string' || !CLIENT_ID_RE.test(p.clientId)) return { ok: false, error: 'Invalid clientId' };
  if (typeof p.body !== 'string') return { ok: false, error: 'body must be a string' };
  if (p.body.trim().length === 0) return { ok: false, error: 'Empty message' };
  if (p.body.length > MAX_BODY_LENGTH) return { ok: false, error: `Message longer than ${MAX_BODY_LENGTH} characters` };

  const to = p.to;
  if (!to || (to.kind !== 'user' && to.kind !== 'group')) return { ok: false, error: 'to.kind must be "user" or "group"' };
  if (to.kind === 'user' && typeof to.id !== 'string') return { ok: false, error: 'to.id must be a username' };
  if (to.kind === 'group' && !Number.isInteger(Number(to.id))) return { ok: false, error: 'to.id must be a group id' };

  const sentAt = Number.isFinite(p.sentAt) ? p.sentAt : Date.now();

  // NOTE: body is passed through untouched — no trimming, no escaping — so it arrives exactly as typed.
  return {
    ok: true,
    value: {
      clientId: p.clientId,
      to: to.kind === 'user' ? { kind: 'user', id: to.id.trim().toLowerCase() } : { kind: 'group', id: Number(to.id) },
      body: p.body,
      sentAt,
    },
  };
}

module.exports = { validateSend, MAX_BODY_LENGTH };
