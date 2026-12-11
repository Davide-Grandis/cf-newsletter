CREATE TABLE IF NOT EXISTS google_connection (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  connected_by            TEXT NOT NULL,
  refresh_token           TEXT NOT NULL,
  access_token            TEXT,
  access_token_expires_at INTEGER,
  scopes                  TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired')),
  connected_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS google_oauth_state (
  state      TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  next       TEXT,
  created_at INTEGER NOT NULL
);
