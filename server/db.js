import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'volna.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE NOT NULL,
  phone         TEXT UNIQUE,
  email         TEXT UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT,
  avatar_color  TEXT NOT NULL DEFAULT 'aurora',
  bio           TEXT NOT NULL DEFAULT '',
  last_seen     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  type            TEXT NOT NULL DEFAULT 'direct',
  title           TEXT,
  avatar_color    TEXT,
  created_by      INTEGER,
  created_at      INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id            INTEGER NOT NULL,
  user_id            INTEGER NOT NULL,
  role               TEXT NOT NULL DEFAULT 'member',
  last_read_id       INTEGER NOT NULL DEFAULT 0,
  joined_at          INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON chat_members(user_id);
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     INTEGER NOT NULL,
  sender_id   INTEGER NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'text',
  text        TEXT NOT NULL DEFAULT '',
  attachment  TEXT,
  reply_to    INTEGER,
  edited_at   INTEGER,
  deleted_at  INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);
CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  emoji      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS calls (
  id         TEXT PRIMARY KEY,
  chat_id    INTEGER NOT NULL,
  caller_id  INTEGER NOT NULL,
  callee_id  INTEGER NOT NULL,
  status     TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  duration   INTEGER
);
CREATE TABLE IF NOT EXISTS codes (
  identifier TEXT PRIMARY KEY,
  code       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS secret_keys (
  user_id    INTEGER PRIMARY KEY,
  key_id     TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS secret_chats (
  chat_id      INTEGER PRIMARY KEY,
  requested_by INTEGER NOT NULL,
  state        TEXT NOT NULL DEFAULT 'requested',
  key_id_a     TEXT,
  key_id_b     TEXT,
  created_at   INTEGER NOT NULL,
  approved_at  INTEGER,
  rejected_at  INTEGER
);
`);

/* --- мягкие миграции: добавляем колонки, если база создана раньше --- */
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('users', 'public_key', 'public_key TEXT');
ensureColumn('users', 'avatar_icon', 'avatar_icon TEXT');
ensureColumn('users', 'hide_online', 'hide_online INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'hide_last_seen', 'hide_last_seen INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'hide_typing', 'hide_typing INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'hide_read', 'hide_read INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'hide_contact_info', 'hide_contact_info INTEGER NOT NULL DEFAULT 0');
ensureColumn('messages', 'enc', 'enc TEXT');

export function now() { return Date.now(); }

export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
