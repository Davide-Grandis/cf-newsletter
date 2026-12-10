CREATE TABLE IF NOT EXISTS ingest_rejections (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  newsletter_id     TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  sent_by           TEXT NOT NULL,
  subject           TEXT NOT NULL,
  reason            TEXT NOT NULL CHECK (reason IN ('attachments','too_large')),
  detail            TEXT NOT NULL,
  source_message_id TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  notified_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_ingest_rejections_pending ON ingest_rejections(id) WHERE notified_at IS NULL;
