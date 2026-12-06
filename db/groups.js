/**
 * db/groups.js — Group chat storage.
 * Owner: Person 4 (group chat feature)
 *
 * Design decision: a group message is stored ONCE (messages.group_id = the group),
 * not one copy per member. Who receives it is decided by group_members.
 * Each member's sync query ("messages after id N that I'm allowed to see") picks it up,
 * so an offline member gets every missed group message exactly once when they reconnect.
 */
const db = require('./database');
const { userExists, normalizeUsername } = require('./auth');

class GroupError extends Error {}

const stmts = {
  insertGroup: db.prepare('INSERT INTO groups (name, created_by, created_at) VALUES (?, ?, ?)'),
  insertMember: db.prepare('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)'),
  isMember: db.prepare('SELECT 1 AS ok FROM group_members WHERE group_id = ? AND username = ?'),
  members: db.prepare('SELECT username FROM group_members WHERE group_id = ? ORDER BY username'),
  groupsFor: db.prepare(`
    SELECT g.id, g.name, g.created_by FROM groups g
    JOIN group_members m ON m.group_id = g.id
    WHERE m.username = ? ORDER BY g.id`),
};

/** Creates a group. The creator is always a member. Runs as one transaction. */
function createGroup(creator, rawName, rawMembers) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name.length === 0 || name.length > 40) throw new GroupError('Group name must be 1-40 characters');
  if (!Array.isArray(rawMembers)) throw new GroupError('members must be a list of usernames');

  const members = [...new Set([creator, ...rawMembers.map(normalizeUsername)])];
  if (members.length < 2) throw new GroupError('A group needs at least one other member');
  for (const m of members) if (!userExists(m)) throw new GroupError(`Unknown user: ${m}`);

  db.exec('BEGIN');
  try {
    const { lastInsertRowid } = stmts.insertGroup.run(name, creator, Date.now());
    const id = Number(lastInsertRowid);
    for (const m of members) stmts.insertMember.run(id, m);
    db.exec('COMMIT');
    return { id, name, createdBy: creator, members: members.sort() };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function isMember(groupId, username) {
  return Boolean(stmts.isMember.get(Number(groupId), username));
}

function membersOf(groupId) {
  return stmts.members.all(Number(groupId)).map((r) => r.username);
}

function groupsFor(username) {
  return stmts.groupsFor.all(username).map((g) => ({
    id: g.id,
    name: g.name,
    createdBy: g.created_by,
    members: membersOf(g.id),
  }));
}

module.exports = { GroupError, createGroup, isMember, membersOf, groupsFor };
