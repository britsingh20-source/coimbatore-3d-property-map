-- Olivetree Closing Desk — D1 schema
CREATE TABLE IF NOT EXISTS leads (
  id         TEXT PRIMARY KEY,
  phone      TEXT UNIQUE,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_meta_leads (
  meta_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS pin_fails (
  ip TEXT PRIMARY KEY,
  n  INTEGER NOT NULL,
  until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS touches (
  k    TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subs (
  endpoint TEXT PRIMARY KEY,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL,
  who      TEXT,
  created  TEXT
);
