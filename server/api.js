/**
 * server/api.js — REST endpoints that are NOT chat messages (shared by both protocols).
 * Owners: Person 4 (accounts, groups) + Person 1 (metrics, join info)
 *
 *   POST /api/register        {username, password}  -> {token, username}
 *   POST /api/login           {username, password}  -> {token, username}
 *   GET  /api/me              -> {username}
 *   GET  /api/users           -> [{username, online}]
 *   GET  /api/groups          -> [{id, name, createdBy, members}]
 *   POST /api/groups          {name, members: [usernames]} -> group
 *   GET  /api/metrics         -> metrics snapshot (JSON)
 *   GET  /api/metrics/stream  -> Server-Sent Events, one snapshot per second (live dashboard)
 *   GET  /api/join-info       -> LAN URLs + QR codes for phones to join
 */
const express = require('express');
const auth = require('../db/auth');
const groups = require('../db/groups');
const hub = require('./hub');
const metrics = require('./metrics');
const chat = require('./chat-service');
const { requireAuth } = require('./auth-middleware');
const { joinInfo } = require('./network');

function createApiRouter({ port }) {
  const router = express.Router();

  // ---------- accounts ----------
  router.post('/register', (req, res) => {
    try {
      res.json(auth.register(req.body.username, req.body.password));
    } catch (err) {
      if (err instanceof auth.AuthError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  router.post('/login', (req, res) => {
    try {
      res.json(auth.login(req.body.username, req.body.password));
    } catch (err) {
      if (err instanceof auth.AuthError) return res.status(401).json({ error: err.message });
      throw err;
    }
  });

  router.get('/me', requireAuth, (req, res) => res.json({ username: req.username }));

  router.get('/users', requireAuth, (req, res) => {
    const online = new Set(hub.onlineUsers());
    res.json(auth.listUsers().map((username) => ({ username, online: online.has(username) })));
  });

  // ---------- groups ----------
  router.get('/groups', requireAuth, (req, res) => res.json(groups.groupsFor(req.username)));

  router.post('/groups', requireAuth, (req, res) => {
    try {
      const group = groups.createGroup(req.username, req.body.name, req.body.members);
      // A system message tells every member (online now or later) that the group exists.
      chat.postGroupSystemMessage(req.username, group.id, `${req.username} created the group "${group.name}"`);
      res.json(group);
    } catch (err) {
      if (err instanceof groups.GroupError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // ---------- monitoring ----------
  router.get('/metrics', (req, res) => res.json(metrics.snapshot()));

  router.get('/metrics/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (snap) => res.write(`data: ${JSON.stringify(snap)}\n\n`);
    send(metrics.snapshot());
    const unsubscribe = metrics.subscribe(send);
    req.on('close', unsubscribe);
  });

  router.get('/join-info', async (req, res, next) => {
    try {
      res.json(await joinInfo(port));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createApiRouter };
