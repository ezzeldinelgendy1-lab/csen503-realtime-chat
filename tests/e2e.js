/**
 * tests/e2e.js — Automated end-to-end check of the grading-rubric scenarios.
 * Run:  npm test
 *
 * Starts its own server on port 3999 with a temporary database, connects fake clients
 * (WebSocket = Protocol A, HTTP long-polling = Protocol B) and checks:
 * special characters, bursts, no loss, no duplicates, offline sync, groups, isolation,
 * abrupt disconnects, dead-client detection, server restart.
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => crypto.randomBytes(12).toString('hex');

// ------------------------------------------------------------------ server process
let server;
function startServer() {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
      env: { ...process.env, PORT: String(PORT), CHAT_DATA_DIR: DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (d) => {
      out += d;
      if (out.includes('LAN Chat server is running')) { clearTimeout(timer); resolve(); }
    });
    server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  });
}
function stopServer() {
  return new Promise((resolve) => { server.once('exit', resolve); server.kill(); });
}

// ------------------------------------------------------------------ helpers
async function http(method, p, { token, body, clientId } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (clientId) headers['X-Client-Id'] = clientId;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}

class WsClient {
  constructor(token) {
    this.token = token;
    this.inbox = [];
    this.acks = new Map();
    this.waiters = [];
    this.answerPings = true;
  }
  connect(since = 0) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${this.token}`);
      this.ws = ws;
      ws.on('open', () => ws.send(JSON.stringify({ type: 'sync', since })));
      ws.on('error', reject);
      ws.on('message', (data) => {
        const f = JSON.parse(data);
        if (f.type === 'ping' && this.answerPings) ws.send(JSON.stringify({ type: 'pong', t: f.t }));
        if (f.type === 'message') this.inbox.push(f.msg);
        if (f.type === 'sync') { this.inbox.push(...f.messages); resolve(f); }
        if (f.type === 'ack' || f.type === 'nack') this.acks.set(f.clientId, f);
        for (const w of [...this.waiters]) w();
      });
    });
  }
  send(to, body, clientId = rid()) {
    this.ws.send(JSON.stringify({ type: 'send', clientId, to, body, sentAt: Date.now() }));
    return clientId;
  }
  waitFor(pred, ms = 3000) {
    return new Promise((resolve, reject) => {
      const check = () => { const v = pred(); if (v) { done(); resolve(v); } };
      const timer = setTimeout(() => { done(); reject(new Error('timed out waiting')); }, ms);
      const done = () => { clearTimeout(timer); this.waiters = this.waiters.filter((w) => w !== check); };
      this.waiters.push(check);
      check();
    });
  }
  bodies(prefix) { return this.inbox.filter((m) => m.body.startsWith(prefix)).map((m) => m.body); }
  maxId() { return Math.max(0, ...this.inbox.map((m) => m.id)); }
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`  FAIL  ${name}\n        ${err.message}`);
  }
}

// ------------------------------------------------------------------ scenarios
async function main() {
  await startServer();
  const reg = async (u) => (await http('POST', '/api/register', { body: { username: u, password: 'pass1234' } })).data;
  const alice = await reg('alice');
  const bob = await reg('bob');
  const carol = await reg('carol');
  const carolTab = 'carol-tab-0001';
  const user = (id) => ({ kind: 'user', id });

  console.log('\nRegistration');
  await test('wrong password is rejected', async () => {
    const r = await http('POST', '/api/login', { body: { username: 'alice', password: 'nope' } });
    assert.strictEqual(r.status, 401);
  });
  await test('passwords are not stored in plain text', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(DATA_DIR, 'chat.db'), { readOnly: true });
    const rows = db.prepare('SELECT password_hash FROM users').all();
    db.close();
    assert.ok(rows.length === 3 && rows.every((r) => !r.password_hash.includes('pass1234')));
  });

  const A = new WsClient(alice.token);
  const B = new WsClient(bob.token);
  await A.connect();
  await B.connect();

  console.log('\nProtocol A (WebSocket)');
  await test('metrics count both connections', async () => {
    assert.strictEqual((await http('GET', '/api/metrics')).data.activeConnections, 2);
  });
  await test('special characters arrive exactly as typed', async () => {
    const body = 'مرحبا "quotes" \'single\' {braces} [x] | pipe \\ backslash literal \\n and \\t\nsecond line\n\tthird <b>tag</b>';
    const cid = A.send(user('bob'), body);
    const got = await B.waitFor(() => B.inbox.find((m) => m.clientId === cid));
    assert.strictEqual(got.body, body);
    await A.waitFor(() => A.acks.get(cid));
  });
  await test('burst of 30 numbered messages: in order, no gaps, no duplicates', async () => {
    for (let i = 1; i <= 30; i++) A.send(user('bob'), `num ${i}`);
    await B.waitFor(() => B.bodies('num ').length >= 30);
    await sleep(300);
    assert.deepStrictEqual(B.bodies('num '), Array.from({ length: 30 }, (_, i) => `num ${i + 1}`));
  });
  await test('two clients sending at the same moment: both arrive', async () => {
    const c1 = A.send(user('bob'), 'same-time from alice');
    const c2 = B.send(user('alice'), 'same-time from bob');
    await B.waitFor(() => B.inbox.find((m) => m.clientId === c1));
    await A.waitFor(() => A.inbox.find((m) => m.clientId === c2));
  });
  await test('invalid message gets a NACK (unknown user)', async () => {
    const cid = A.send(user('nobody'), 'x');
    const ack = await A.waitFor(() => A.acks.get(cid));
    assert.strictEqual(ack.type, 'nack');
  });

  console.log('\nProtocol B (HTTP long-polling)');
  await test('HTTP client receives a message through a waiting long-poll (< 1 s)', async () => {
    const first = await http('GET', '/api/http/poll?since=0', { token: carol.token, clientId: carolTab });
    const pending = http('GET', `/api/http/poll?since=${first.data.maxSeq}`, { token: carol.token, clientId: carolTab });
    await sleep(300);
    const t0 = Date.now();
    A.send(user('carol'), 'hello carol');
    const r = await pending;
    assert.ok(r.data.messages.some((m) => m.body === 'hello carol'));
    assert.ok(Date.now() - t0 < 1000, 'took too long');
  });
  await test('HTTP client sends, WebSocket client receives live', async () => {
    const cid = rid();
    const r = await http('POST', '/api/http/send', {
      token: carol.token, clientId: carolTab,
      body: { type: 'send', clientId: cid, to: user('alice'), body: 'hi from http', sentAt: Date.now() },
    });
    assert.strictEqual(r.data.type, 'ack');
    await A.waitFor(() => A.inbox.find((m) => m.clientId === cid));
  });
  await test('messages appear only on the recipient', async () => {
    assert.ok(!B.inbox.some((m) => m.body === 'hello carol' || m.body === 'hi from http'));
  });

  console.log('\nOffline sync / no loss / no duplication');
  let B2;
  await test('offline recipient gets 3 missed messages exactly once after reconnect', async () => {
    const since = B.maxId();
    B.ws.close();
    await sleep(200);
    const ids = [1, 2, 3].map((i) => A.send(user('bob'), `offline ${i}`));
    await A.waitFor(() => ids.every((c) => A.acks.get(c)));
    B2 = new WsClient(bob.token);
    await B2.connect(since);
    assert.deepStrictEqual(B2.bodies('offline '), ['offline 1', 'offline 2', 'offline 3']);
  });
  await test('re-sending the same clientId is ACKed but not delivered twice', async () => {
    const cid = A.send(user('bob'), 'dup test');
    await A.waitFor(() => A.acks.get(cid));
    A.acks.delete(cid);
    A.send(user('bob'), 'dup test', cid);
    const ack2 = await A.waitFor(() => A.acks.get(cid));
    assert.strictEqual(ack2.duplicate, true);
    await sleep(400);
    assert.strictEqual(B2.bodies('dup test').length, 1);
  });

  console.log('\nGroup chat');
  await test('group message reaches every member (WS and HTTP), never as 1-to-1', async () => {
    const g = (await http('POST', '/api/groups', { token: alice.token, body: { name: 'team', members: ['bob', 'carol'] } })).data;
    assert.deepStrictEqual(g.members, ['alice', 'bob', 'carol']);
    const cid = A.send({ kind: 'group', id: g.id }, 'group hello');
    const got = await B2.waitFor(() => B2.inbox.find((m) => m.clientId === cid));
    assert.strictEqual(got.to.kind, 'group');
    const poll = await http('GET', '/api/http/poll?since=0', { token: carol.token, clientId: carolTab });
    assert.strictEqual(poll.data.messages.filter((m) => m.clientId === cid).length, 1);
  });
  await test('non-member cannot post to a group', async () => {
    const g = (await http('POST', '/api/groups', { token: alice.token, body: { name: 'pair', members: ['bob'] } })).data;
    const r = await http('POST', '/api/http/send', {
      token: carol.token, clientId: carolTab,
      body: { type: 'send', clientId: rid(), to: { kind: 'group', id: g.id }, body: 'let me in', sentAt: Date.now() },
    });
    assert.strictEqual(r.status, 400);
  });

  console.log('\nRobustness');
  await test('abrupt disconnect: server survives, others keep chatting, count drops', async () => {
    const before = (await http('GET', '/api/metrics')).data.byProtocol.ws;
    const C = new WsClient(carol.token);
    await C.connect();
    C.ws.terminate(); // like killing the browser
    await sleep(400);
    assert.strictEqual((await http('GET', '/api/metrics')).data.byProtocol.ws, before);
    const cid = A.send(user('bob'), 'still working');
    await B2.waitFor(() => B2.inbox.find((m) => m.clientId === cid));
  });
  await test('silent dead client (like airplane mode) is removed within 10 s', async () => {
    const D = new WsClient(carol.token);
    D.answerPings = false; // stays connected but never answers: looks like a phone in airplane mode
    await D.connect();
    const t0 = Date.now();
    for (;;) {
      const m = (await http('GET', '/api/metrics')).data;
      if (!m.connections.some((c) => c.username === 'carol' && c.protocol === 'ws')) break;
      if (Date.now() - t0 > 10000) throw new Error('still connected after 10 s');
      await sleep(250);
    }
    console.log(`        removed after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  });
  await test('HTTP client that stops polling is removed', async () => {
    assert.strictEqual((await http('GET', '/api/metrics')).data.byProtocol.http, 0);
  });

  console.log('\nPersistence');
  await test('server restart: no accepted message lost, login token still valid', async () => {
    await stopServer();
    await startServer();
    const B3 = new WsClient(bob.token);
    await B3.connect(0);
    assert.strictEqual(B3.bodies('num ').length, 30);
    for (const b of ['offline 1', 'offline 2', 'offline 3', 'dup test', 'group hello', 'still working']) {
      assert.strictEqual(B3.bodies(b).length, 1, `missing or duplicated: ${b}`);
    }
    B3.ws.close();
  });

  A.ws.close();
  B2.ws.close();
  await stopServer();
}

main()
  .catch((err) => { console.error(err); results.push(false); })
  .finally(() => {
    if (server && server.exitCode === null) server.kill();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    const passed = results.filter(Boolean).length;
    console.log(`\n${passed}/${results.length} passed`);
    process.exit(passed === results.length ? 0 : 1);
  });
