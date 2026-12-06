/**
 * client/js/app.js — The UI controller: screens, rendering, and wiring everything together.
 * Owner: Person 3 (client)
 *
 * Screens (index.html):  login  ->  chat list  ->  one chat
 *
 * Data flow when you SEND:
 *   type text -> sendMessage() -> message shown as "Sending…" + saved in the outbox
 *   -> transport.send() -> server stores it -> ACK -> handleAck() -> shown as "✓ 35 ms"
 *   If there is no ACK (offline, lost), the outbox re-sends it every 4 s and on reconnect.
 *
 * Data flow when you RECEIVE:
 *   transport gets a message (pushed live, or in a sync after reconnect)
 *   -> handleIncoming() -> store.addMessage() drops duplicates -> render()
 */
import { api } from './api.js';
import { ChatStore } from './store.js';
import { WsTransport } from './transport-ws.js';
import { HttpTransport } from './transport-http.js';
import { el, formatTime, newId, loadJson, saveJson } from './util.js';

const RESEND_CHECK_EVERY_MS = 2000;
const RESEND_AFTER_MS = 4000;

const $ = (id) => document.getElementById(id);

const state = {
  token: null,
  me: null,
  protocol: 'ws', // 'ws' = Protocol A, 'http' = Protocol B
  store: null,
  transport: null,
  status: 'offline',
  activeKey: null, // conversation currently open, e.g. "u:bob" or "g:3"
  firstSendAt: new Map(), // clientId -> performance.now() of first send (for latency)
  lastTryAt: new Map(), // clientId -> Date.now() of last send attempt (for resends)
  latencies: [], // send -> ACK round-trip times in ms
};

// ================================================================ startup / login

async function init() {
  bindEvents();
  $('login-protocol').value = loadJson('protocol', 'ws');

  const saved = loadJson('session', null);
  if (saved && saved.token) {
    try {
      const { username } = await api.me(saved.token);
      return enterApp(saved.token, username);
    } catch (err) {
      // Server unreachable (not a rejected token): open the app anyway; it will reconnect.
      if (err.status !== 401) return enterApp(saved.token, saved.username);
      localStorage.removeItem('session');
    }
  }
  showView('login');
}

async function doAuth(kind) {
  const username = $('login-username').value;
  const password = $('login-password').value;
  $('login-error').textContent = '';
  try {
    const result = kind === 'register' ? await api.register(username, password) : await api.login(username, password);
    saveJson('protocol', $('login-protocol').value);
    enterApp(result.token, result.username);
  } catch (err) {
    $('login-error').textContent = err.message;
  }
}

function enterApp(token, me) {
  state.token = token;
  state.me = me;
  state.protocol = loadJson('protocol', 'ws');
  state.store = new ChatStore(me);
  saveJson('session', { token, username: me });

  $('me-label').textContent = `Logged in as ${me}`;
  $('protocol-switch').value = state.protocol;
  $('login-password').value = '';

  showView('list');
  render();
  refreshDirectory();
  startTransport();
  clearInterval(state.resendTimer);
  state.resendTimer = setInterval(resendUnacked, RESEND_CHECK_EVERY_MS);
}

function logout(message = '') {
  state.transport?.stop();
  state.transport = null;
  clearInterval(state.resendTimer);
  localStorage.removeItem('session');
  state.store = null;
  state.activeKey = null;
  showView('login');
  $('login-error').textContent = message;
}

// ================================================================ transport (protocol A or B)

function startTransport() {
  state.transport?.stop();
  const Transport = state.protocol === 'http' ? HttpTransport : WsTransport;
  state.transport = new Transport({
    token: state.token,
    getSince: () => state.store.syncedSeq,
    handlers: {
      onStatus: setStatus,
      onMessages: handleIncoming,
      onAck: handleAck,
      onNack: handleNack,
      onPresence: handlePresence,
      onReady: flushOutbox,
      onAuthError: () => logout('Your session expired. Please log in again.'),
    },
  });
  state.transport.start();
}

function setStatus(status) {
  state.status = status;
  renderStatus();
}

/**
 * Messages from the server. info.fromSync = true for a sync answer (with info.maxSeq),
 * false for a single live push.
 */
function handleIncoming(messages, info) {
  const store = state.store;
  if (!store) return;
  let changed = false;
  let unknownName = false;

  for (const m of messages) {
    if (store.addMessage(m) !== 'duplicate') changed = true;
    if (m.to.kind === 'group' && !store.groups.has(m.to.id)) unknownName = true;
    if (m.from !== state.me && !store.users.has(m.from)) unknownName = true;
    // Live pushes only move syncedSeq forward once the post-reconnect sync is complete;
    // otherwise we could skip over messages that the sync hasn't delivered yet.
    if (!info.fromSync && info.synced) store.syncedSeq = Math.max(store.syncedSeq, m.id);
  }
  if (info.fromSync) store.syncedSeq = Math.max(store.syncedSeq, info.maxSeq);

  if (unknownName) refreshDirectory(); // e.g. we were just added to a new group
  if (changed) render();
}

function handleAck(ack) {
  const store = state.store;
  if (!store) return;
  const m = store.markAcked(ack.clientId, ack.id, ack.serverTs);
  const started = state.firstSendAt.get(ack.clientId);
  if (m && started != null && m.latencyMs == null) {
    m.latencyMs = Math.round(performance.now() - started);
    state.latencies.push(m.latencyMs);
  }
  state.firstSendAt.delete(ack.clientId);
  state.lastTryAt.delete(ack.clientId);
  render();
  if ($('stats-dialog').open) renderStats();
}

function handleNack(nack) {
  state.store?.markFailed(nack.clientId, nack.error);
  render();
}

function handlePresence(online) {
  const store = state.store;
  if (!store) return;
  store.online = new Set(online || []);
  if ((online || []).some((u) => !store.users.has(u))) refreshDirectory(); // a new user registered
  render();
}

// ================================================================ sending + outbox

function sendMessage(body) {
  const store = state.store;
  const conv = store.conversation(state.activeKey);
  const payload = {
    type: 'send',
    clientId: newId(),
    to: { kind: conv.kind, id: conv.id },
    body, // exactly as typed — JSON takes care of quotes, \, |, newlines, Arabic...
    sentAt: Date.now(),
  };
  store.addMessage({ clientId: payload.clientId, from: state.me, to: payload.to, body, sentAt: payload.sentAt, kind: 'text', id: null });
  store.addToOutbox(payload); // stays here until the server ACKs it
  trySend(payload);
  render(true);
}

function trySend(payload) {
  if (!state.firstSendAt.has(payload.clientId)) state.firstSendAt.set(payload.clientId, performance.now());
  state.lastTryAt.set(payload.clientId, Date.now());
  state.transport?.send(payload); // returns false when offline — that's fine, the outbox keeps it
}

/** Called when the transport becomes ready (after connect + sync): send everything waiting. */
function flushOutbox() {
  for (const p of [...state.store.outbox]) trySend(p);
  render();
}

/** Every 2 s: re-send messages that have waited more than 4 s without an ACK. */
function resendUnacked() {
  if (!state.store || !state.transport?.ready) return;
  const now = Date.now();
  for (const p of [...state.store.outbox]) {
    if (now - (state.lastTryAt.get(p.clientId) || 0) > RESEND_AFTER_MS) trySend(p);
  }
}

// ================================================================ users & groups

let directoryLoading = null;
let directoryAgain = false;

/** Reloads the user list and my groups. Safe to call often; calls are merged. */
function refreshDirectory() {
  if (directoryLoading) {
    directoryAgain = true;
    return directoryLoading;
  }
  const store = state.store;
  directoryLoading = (async () => {
    try {
      const [users, groups] = await Promise.all([api.users(state.token), api.groups(state.token)]);
      if (store !== state.store) return; // logged out meanwhile
      store.users = new Map(users.map((u) => [u.username, u]));
      store.groups = new Map(groups.map((g) => [g.id, g]));
      render();
    } catch (err) {
      if (err.status === 401) logout('Your session expired. Please log in again.');
    } finally {
      directoryLoading = null;
      if (directoryAgain) {
        directoryAgain = false;
        refreshDirectory();
      }
    }
  })();
  return directoryLoading;
}

function openGroupDialog() {
  const box = $('group-members');
  box.replaceChildren();
  const others = [...state.store.users.keys()].filter((u) => u !== state.me);
  if (others.length === 0) box.append(el('p', 'muted', 'No other users yet.'));
  for (const name of others) {
    const label = el('label', 'check');
    const input = el('input');
    input.type = 'checkbox';
    input.value = name;
    label.append(input, el('span', null, name));
    box.append(label);
  }
  $('group-name').value = '';
  $('group-error').textContent = '';
  $('group-dialog').showModal();
}

async function createGroup(event) {
  event.preventDefault();
  const name = $('group-name').value;
  const members = [...$('group-members').querySelectorAll('input:checked')].map((i) => i.value);
  if (members.length === 0) {
    $('group-error').textContent = 'Pick at least one member.';
    return;
  }
  try {
    const group = await api.createGroup(state.token, name, members);
    await refreshDirectory();
    $('group-dialog').close();
    openChat(`g:${group.id}`);
  } catch (err) {
    $('group-error').textContent = err.message;
  }
}

// ================================================================ navigation

function showView(name) {
  for (const v of ['login', 'list', 'chat']) $(`view-${v}`).classList.toggle('hidden', v !== name);
  $('status-bar').classList.toggle('hidden', name === 'login');
}

function openChat(key) {
  state.activeKey = key;
  history.pushState({ chat: key }, '');
  showView('chat');
  render(true);
  if (!matchMedia('(pointer: coarse)').matches) $('composer-input').focus();
}

function closeChat() {
  state.activeKey = null;
  showView('list');
  render();
}

// ================================================================ rendering

function conversationTitle(key) {
  const conv = state.store.conversation(key);
  if (conv.kind === 'group') return state.store.groups.get(conv.id)?.name || `Group ${conv.id}`;
  return conv.id;
}

function render(scrollToEnd = false) {
  if (!state.store) return;
  renderStatus();
  renderList();
  if (state.activeKey) renderChat(scrollToEnd);
}

function renderStatus() {
  const bar = $('status-bar');
  const waiting = state.store ? state.store.outbox.length : 0;
  bar.className = `status-bar ${state.status}`;
  if (!state.store) bar.classList.add('hidden');
  if (state.status === 'online') {
    bar.textContent = `● Online · ${state.transport?.label || ''}`;
  } else if (state.status === 'connecting') {
    bar.textContent = 'Connecting…';
  } else {
    bar.textContent = `Offline · reconnecting…${waiting ? ` (${waiting} waiting to send)` : ''}`;
  }
}

function renderList() {
  const store = state.store;
  const items = [];
  for (const g of store.groups.values()) items.push({ key: `g:${g.id}`, title: g.name, group: true });
  for (const u of store.users.keys()) if (u !== state.me) items.push({ key: `u:${u}`, title: u, online: store.online.has(u) });

  const lastTime = (key) => {
    const m = store.lastMessage(key);
    return m ? m.serverTs || m.sentAt : 0;
  };
  items.sort((a, b) => lastTime(b.key) - lastTime(a.key) || a.title.localeCompare(b.title));

  const list = $('conversation-list');
  if (items.length === 0) {
    list.replaceChildren(el('li', 'empty', 'No other users yet. Ask your teammates to register.'));
    return;
  }

  list.replaceChildren(
    ...items.map((item) => {
      const li = el('li');
      const btn = el('button', 'conv-item');
      btn.type = 'button';
      btn.dataset.key = item.key;

      const avatar = el('span', `avatar${item.group ? ' group' : ''}`, item.group ? '#' : item.title[0].toUpperCase());
      if (item.online) avatar.append(el('span', 'online-dot'));

      const last = store.lastMessage(item.key);
      let preview = item.group ? `${store.groups.get(Number(item.key.slice(2)))?.members.length || ''} members` : item.online ? 'online' : 'offline';
      if (last) {
        const who = last.kind === 'system' ? '' : last.from === state.me ? 'You: ' : item.group ? `${last.from}: ` : '';
        preview = who + last.body.replace(/\s+/g, ' ');
      }

      const text = el('span', 'conv-text');
      text.append(el('span', 'conv-title', item.title), el('span', 'conv-preview', preview));
      text.lastChild.dir = 'auto';

      const side = el('span', 'conv-side');
      if (last) side.append(el('span', 'conv-time', formatTime(last.serverTs || last.sentAt)));
      const unread = store.unreadCount(item.key);
      if (unread) side.append(el('span', 'badge', String(unread)));

      btn.append(avatar, text, side);
      li.append(btn);
      return li;
    }),
  );
}

function renderChat(scrollToEnd) {
  const store = state.store;
  const key = state.activeKey;
  const conv = store.conversation(key);
  const listEl = $('message-list');
  const nearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 80;

  $('chat-title').textContent = conversationTitle(key);
  if (conv.kind === 'group') {
    $('chat-subtitle').textContent = (store.groups.get(conv.id)?.members || []).join(', ');
  } else {
    $('chat-subtitle').textContent = store.online.has(conv.id) ? 'online' : 'offline';
  }

  listEl.replaceChildren(
    ...conv.messages.map((m) => {
      if (m.kind === 'system') return el('li', 'msg system', m.body);
      const mine = m.from === state.me;
      const li = el('li', `msg ${mine ? 'mine' : 'theirs'}`);
      if (conv.kind === 'group' && !mine) li.append(el('div', 'msg-from', m.from));
      const body = el('div', 'msg-body', m.body); // textContent: shown exactly as typed
      body.dir = 'auto'; // Arabic flows right-to-left automatically
      const meta = el('div', 'msg-meta', formatTime(m.serverTs || m.sentAt));
      if (mine) {
        let s = '';
        if (m.status === 'pending') s = ' · Sending…';
        else if (m.status === 'failed') s = ` · Not sent: ${m.error}`;
        else s = m.latencyMs != null ? ` · ✓ ${m.latencyMs} ms` : ' · ✓';
        meta.append(s);
        if (m.status === 'failed') li.classList.add('failed');
      }
      li.append(body, meta);
      return li;
    }),
  );
  if (conv.messages.length === 0) listEl.append(el('li', 'empty', 'No messages yet. Say hi!'));

  if (scrollToEnd || nearBottom) listEl.scrollTop = listEl.scrollHeight;

  // The chat is on screen, so its messages count as read.
  if (document.visibilityState === 'visible') store.markRead(key);

  // Unread count of OTHER chats, shown on the back button.
  let otherUnread = 0;
  for (const k of store.conversations.keys()) if (k !== key) otherUnread += store.unreadCount(k);
  $('back-unread').textContent = otherUnread ? String(otherUnread) : '';
  $('back-unread').classList.toggle('hidden', otherUnread === 0);
}

// ================================================================ events

function bindEvents() {
  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    doAuth('login');
  });
  $('register-btn').addEventListener('click', () => {
    if ($('login-form').reportValidity()) doAuth('register');
  });
  $('logout-btn').addEventListener('click', () => logout());

  $('protocol-switch').addEventListener('change', (e) => {
    state.protocol = e.target.value;
    saveJson('protocol', state.protocol);
    startTransport(); // switch protocol live: no reload, no server restart
  });

  $('conversation-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.conv-item');
    if (btn) openChat(btn.dataset.key);
  });
  $('back-btn').addEventListener('click', () => history.back());
  window.addEventListener('popstate', () => { if (state.activeKey) closeChat(); });

  const input = $('composer-input');
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const body = input.value;
    if (body.trim() === '') return;
    sendMessage(body);
    input.value = '';
    autoGrow();
    input.focus();
  });
  // Desktop: Enter sends, Shift+Enter = new line. Phones: Enter is a new line, use the Send button.
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });
  const autoGrow = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  };
  input.addEventListener('input', autoGrow);

  $('new-group-btn').addEventListener('click', openGroupDialog);
  $('group-form').addEventListener('submit', createGroup);
  $('group-cancel').addEventListener('click', () => $('group-dialog').close());

  $('stats-btn').addEventListener('click', openStats);
  $('stats-run').addEventListener('click', runLatencyTest);
  $('stats-reset').addEventListener('click', () => {
    state.latencies = [];
    $('stats-progress').textContent = 'Cleared. Start a new measurement.';
    renderStats();
  });
  $('stats-close').addEventListener('click', () => $('stats-dialog').close());
  $('stats-note').addEventListener('input', renderStats);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') render();
  });
}

// ================================================================ latency stats (performance evaluation)
//
// Every message we send records its send -> ACK round-trip time in state.latencies.
// The "Stats" button in a chat shows them on the phone itself (phones have no console),
// and can send 20 numbered test messages to the open chat to collect samples quickly.

const TEST_MESSAGES = 20;
const TEST_GAP_MS = 500;

function computeStats() {
  const l = state.latencies;
  if (!l.length) return { protocol: state.protocol, samples: 0 };
  const sorted = [...l].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  // Even number of samples: the median is the average of the two middle values.
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    protocol: state.protocol,
    samples: l.length,
    avgMs: +(l.reduce((a, b) => a + b, 0) / l.length).toFixed(1),
    minMs: sorted[0],
    medianMs: median,
    maxMs: sorted[sorted.length - 1],
    all: l.slice(),
  };
}

/** Also available in a laptop browser's console: chatStats() */
window.chatStats = computeStats;

function renderStats() {
  const s = computeStats();
  const protocolName = s.protocol === 'http' ? 'B (HTTP long-polling)' : 'A (WebSocket)';
  const cells = [
    ['Samples', s.samples],
    ['Average', s.samples ? `${s.avgMs} ms` : '–'],
    ['Median', s.samples ? `${s.medianMs} ms` : '–'],
    ['Min', s.samples ? `${s.minMs} ms` : '–'],
    ['Max', s.samples ? `${s.maxMs} ms` : '–'],
    ['Protocol', s.protocol === 'http' ? 'B' : 'A'],
  ];
  $('stats-summary').replaceChildren(
    ...cells.map(([label, value]) => {
      const box = el('div', 'stat');
      box.append(el('div', 'stat-value', String(value)), el('div', 'stat-label', label));
      return box;
    }),
  );
  $('stats-text').value = s.samples
    ? [
        `Setup: ${$('stats-note').value || '(no note)'}`,
        `Protocol: ${protocolName}`,
        `User: ${state.me}  Time: ${new Date().toLocaleString()}`,
        `Samples: ${s.samples}  Avg: ${s.avgMs} ms  Median: ${s.medianMs} ms  Min: ${s.minMs} ms  Max: ${s.maxMs} ms`,
        `All (ms): ${s.all.join(', ')}`,
      ].join('\n')
    : 'No samples yet. Send some messages or press "Send 20 test messages".';
}

function openStats() {
  renderStats();
  $('stats-dialog').showModal();
}

/** Sends 20 numbered messages to the open chat, 0.5 s apart, to collect latency samples. */
async function runLatencyTest() {
  if (state.testRunning) return;
  if (!state.transport?.ready) {
    $('stats-progress').textContent = 'You are offline — connect first, otherwise the waiting time is measured too.';
    return;
  }
  state.testRunning = true;
  $('stats-run').disabled = true;
  try {
    for (let i = 1; i <= TEST_MESSAGES; i++) {
      $('stats-progress').textContent = `Sending test message ${i} of ${TEST_MESSAGES}…`;
      sendMessage(`latency test ${i}/${TEST_MESSAGES}`);
      await new Promise((r) => setTimeout(r, TEST_GAP_MS));
    }
    $('stats-progress').textContent = 'Done. Copy the results into your report.';
  } finally {
    state.testRunning = false;
    $('stats-run').disabled = false;
    renderStats();
  }
}

init();
