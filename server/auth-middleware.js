/**
 * server/auth-middleware.js — Express middleware that checks the login token.
 * Owner: Person 4
 *
 * HTTP requests carry the token in the header:  Authorization: Bearer <token>
 * On success, req.username is set for the route handlers.
 */
const { userFromToken } = require('../db/auth');

function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const username = userFromToken(token);
  if (!username) return res.status(401).json({ error: 'Not logged in' });
  req.username = username;
  next();
}

module.exports = { requireAuth };
