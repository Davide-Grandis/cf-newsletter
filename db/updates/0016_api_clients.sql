-- Machine API access: Cloudflare Access service tokens allowed to call /api/v1.
-- Additive only: two new tables.
CREATE TABLE IF NOT EXISTS api_clients (
  id         TEXT PRIMARY KEY,
  client_id  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name       TEXT NOT NULL,
  expires_at TEXT,
  disabled   INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  last_ip    TEXT
);

CREATE TABLE IF NOT EXISTS api_client_grants (
  api_client_id TEXT NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  newsletter_id TEXT NOT NULL,
  level         TEXT NOT NULL CHECK (level IN ('read','edit')),
  PRIMARY KEY (api_client_id, newsletter_id)
);
CREATE INDEX IF NOT EXISTS idx_api_client_grants_newsletter ON api_client_grants(newsletter_id);
