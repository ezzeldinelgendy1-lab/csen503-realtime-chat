/**
 * server/index.js — Entry point. Run with:  npm start
 * Owner: Person 1 (server core)
 *
 * One Node.js process does everything:
 *   - serves the web client (client/ folder) so phones only need a URL
 *   - Protocol A: WebSocket server on /ws            (protocols/websocket.js)
 *   - Protocol B: HTTP long-polling on /api/http/*   (protocols/http-longpoll.js)
 *   - REST API for accounts, groups, metrics         (server/api.js)
 * It listens on 0.0.0.0, i.e. on every network interface, so phones on the LAN can reach it.
 *
 * Node.js is single-threaded but event-driven: sockets are non-blocking, so one silent or
 * slow client never blocks the others — each event (new frame, new request) is handled
 * as it arrives.
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { createApiRouter } = require('./api');
const { createHttpProtocolRouter } = require('../protocols/http-longpoll');
const { attachWebSocket } = require('../protocols/websocket');
const { printJoinInfo } = require('./network');

const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.use('/api/http', createHttpProtocolRouter()); // Protocol B
app.use('/api', createApiRouter({ port: PORT }));
app.use(express.static(path.join(__dirname, '..', 'client'), { extensions: ['html'] }));

// Any error inside a route ends up here: answer with JSON, keep the server running.
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' });
  console.error('[http] error:', err);
  if (!res.headersSent) res.status(500).json({ error: 'Server error' });
});

const server = http.createServer(app);
attachWebSocket(server); // Protocol A shares the same port

server.listen(PORT, '0.0.0.0', () => {
  printJoinInfo(PORT).catch((err) => console.error(err));
});

// Last line of defence: log unexpected errors instead of crashing, so one bad
// client can never take the server down for everyone else.
process.on('uncaughtException', (err) => console.error('[guard] uncaught exception:', err));
process.on('unhandledRejection', (err) => console.error('[guard] unhandled rejection:', err));
