/**
 * db/database.js — Opens the SQLite database and creates the tables.
 * Owner: Person 4 (storage)
 *
 * We use node:sqlite (built into Node 22.13+), so there is nothing native to install.
 * The database is a single file: data/chat.db (override with CHAT_DATA_DIR).
 *
 * Tables
 *   users          one row per registered user (password stored as salted scrypt hash)
 *   sessions       login tokens, so a phone stays logged in across server restarts
 *   groups         group chats
 *   group_members  which user is in which group
 *   messages       every chat message, ONE row per message (also for groups)
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.CHAT_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'chat.db'));

db.exec(`
  PRAGMA journal_mode = WAL;     -- readers don't block the writer
  PRAGMA synchronous = FULL;     -- a message is safely on disk BEFORE we send the ACK
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    username      TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    username   TEXT NOT NULL REFERENCES users(username),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS groups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(username),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL REFERENCES groups(id),
    username TEXT    NOT NULL REFERENCES users(username),
    PRIMARY KEY (group_id, username)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT, -- global sequence number, used for sync ("give me everything after id N")
    client_id  TEXT NOT NULL UNIQUE,              -- random id chosen by the sender; UNIQUE makes resends harmless (no duplicates)
    sender     TEXT NOT NULL,
    recipient  TEXT,                              -- set for one-to-one messages
    group_id   INTEGER,                           -- set for group messages
    kind       TEXT NOT NULL DEFAULT 'text',      -- 'text' or 'system' (e.g. "created the group")
    body       TEXT NOT NULL,
    sent_at    INTEGER NOT NULL,                  -- sender's clock (ms)
    server_ts  INTEGER NOT NULL                   -- server's clock when stored (ms)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient, id);
  CREATE INDEX IF NOT EXISTS idx_messages_sender    ON messages(sender, id);
  CREATE INDEX IF NOT EXISTS idx_messages_group     ON messages(group_id, id);
`);

module.exports = db;
