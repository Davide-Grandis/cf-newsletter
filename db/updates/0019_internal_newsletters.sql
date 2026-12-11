ALTER TABLE newsletters ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0,1));
ALTER TABLE newsletters ADD COLUMN directory_synced_at TEXT;
ALTER TABLE subscribers ADD COLUMN source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local','directory'));
ALTER TABLE subscribers ADD COLUMN directory_synced_at TEXT;
CREATE TABLE IF NOT EXISTS newsletter_directory_lists (
  newsletter_id TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  address       TEXT NOT NULL COLLATE NOCASE,
  provider      TEXT NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (newsletter_id, address)
);
