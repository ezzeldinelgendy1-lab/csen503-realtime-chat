/**
 * server/chat-service.js — Protocol-independent chat logic.
 * Owners: Person 2 (send/ack rules) + Person 4 (storage, groups)
 *
 * Both protocols call the same two functions, so they behave identically:
 *   handleSend(username, payload) -> validate, authorize, STORE, then deliver, then return the ACK
 *   sync(username, since)         -> every message for this user with id > since
 *
 * Order matters for "no loss": the message is written to the database BEFORE the ACK is sent.
 * If the server crashes after storing but before the ACK, the client re-sends; the UNIQUE
 * clientId makes that re-send a no-op, so there is no duplicate either.
 */
const crypto = require('crypto');
const hub = require('./hub');
const metrics = require('./metrics');
const { validateSend } = require('../protocols/message');
const messages = require('../db/messages');
const groups = require('../db/groups');
const auth = require('../db/auth');

/** An error caused by the client's request (it is reported back as a NACK). */
class ChatError extends Error {}

function handleSend(username, payload) {
  const check = validateSend(payload);
  if (!check.ok) throw new ChatError(check.error);
  const m = check.value;

  let recipients;
  let record;
  if (m.to.kind === 'user') {
    if (!auth.userExists(m.to.id)) throw new ChatError(`Unknown user: ${m.to.id}`);
    recipients = [m.to.id, username]; // the sender's other devices get a copy too
    record = { recipient: m.to.id };
  } else {
    if (!groups.isMember(m.to.id, username)) throw new ChatError('You are not a member of this group');
    recipients = groups.membersOf(m.to.id);
    record = { groupId: m.to.id };
  }

  const { msg, duplicate } = messages.save({
    clientId: m.clientId,
    sender: username,
    body: m.body,
    sentAt: m.sentAt,
    ...record,
  });
  metrics.messageIn();

  if (duplicate) {
    // Already stored and delivered before: just ACK again, don't deliver twice.
    metrics.duplicateDropped();
  } else {
    metrics.messagesOut(hub.deliver(recipients, msg));
  }
  return { clientId: msg.clientId, id: msg.id, serverTs: msg.serverTs, duplicate };
}

function sync(username, since) {
  const from = Number.isInteger(Number(since)) && Number(since) > 0 ? Number(since) : 0;
  return messages.forUser(username, from);
}

/** Posts a "system" message into a group (e.g. "alice created the group"). */
function postGroupSystemMessage(sender, groupId, body) {
  const { msg } = messages.save({
    clientId: `sys-${crypto.randomUUID()}`,
    sender,
    groupId,
    kind: 'system',
    body,
    sentAt: Date.now(),
  });
  metrics.messagesOut(hub.deliver(groups.membersOf(groupId), msg));
  return msg;
}

module.exports = { ChatError, handleSend, sync, postGroupSystemMessage };
