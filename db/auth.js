/**
 * db/auth.js — Registration, login and session tokens.
 * Owner: Person 4 (registration feature)
 *
 * Design decisions
 *  - Passwords are NEVER stored in plain text. We store scrypt(password, salt):
 *    scrypt is a deliberately slow key-derivation function from Node's crypto module,
 *    and the random per-user salt means two users with the same password get different hashes.
 *  - Login creates a random 48-hex-char token saved in the sessions table.
 *    The client sends this token on every request / WebSocket connection.
 *    Because tokens live in the database, users stay logged in after a server restart.
 */
const crypto = require('crypto');
const db = require('./database');

const USERNAME_RE = /^[a-z0-9_]{2,20}$/;

class AuthError extends Error {}

const stmts = {
  findUser: db.prepare('SELECT username, password_hash, salt FROM users WHERE username = ?'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash, salt, created_at) VALUES (?, ?, ?, ?)'),
  insertSession: db.prepare('INSERT INTO sessions (token, username, created_at) VALUES (?, ?, ?)'),
  findSession: db.prepare('SELECT username FROM sessions WHERE token = ?'),
  allUsers: db.prepare('SELECT username FROM users ORDER BY username'),
};

/** Usernames are case-insensitive: we always store and compare them in lower case. */
function normalizeUsername(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function register(rawUsername, password) {
  const username = normalizeUsername(rawUsername);
  if (!USERNAME_RE.test(username)) throw new AuthError('Username must be 2-20 letters, digits or _');
  if (typeof password !== 'string' || password.length < 4) throw new AuthError('Password must be at least 4 characters');
  if (stmts.findUser.get(username)) throw new AuthError('Username already taken');

  const salt = crypto.randomBytes(16).toString('hex');
  stmts.insertUser.run(username, hashPassword(password, salt), salt, Date.now());
  return login(username, password);
}

function login(rawUsername, password) {
  const username = normalizeUsername(rawUsername);
  const user = stmts.findUser.get(username);
  // Same error for "no such user" and "wrong password", so attackers can't probe usernames.
  if (!user || typeof password !== 'string') throw new AuthError('Wrong username or password');

  const expected = Buffer.from(user.password_hash, 'hex');
  const actual = Buffer.from(hashPassword(password, user.salt), 'hex');
  if (!crypto.timingSafeEqual(expected, actual)) throw new AuthError('Wrong username or password');

  const token = crypto.randomBytes(24).toString('hex');
  stmts.insertSession.run(token, username, Date.now());
  return { token, username };
}

/** Returns the username for a token, or null if the token is unknown. */
function userFromToken(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const row = stmts.findSession.get(token);
  return row ? row.username : null;
}

function userExists(username) {
  return Boolean(stmts.findUser.get(normalizeUsername(username)));
}

function listUsers() {
  return stmts.allUsers.all().map((r) => r.username);
}

module.exports = { AuthError, register, login, userFromToken, userExists, listUsers, normalizeUsername };
