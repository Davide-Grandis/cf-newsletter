-- Newsletter D1 schema

PRAGMA foreign_keys = ON;

-- A newsletter is an independent mailing list with its own inbound address,
-- author allow-list and subscriber list. Inbound email is routed to a
-- newsletter by matching the recipient address against `inbound_address`.
CREATE TABLE IF NOT EXISTS newsletters (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  inbound_address TEXT NOT NULL UNIQUE COLLATE NOCASE,
  -- Optional per-newsletter sender (the outgoing `From:`). NULL falls back to
  -- newsletter@<BASE_DOMAIN>. Must be on the configured sending domain.
  from_address    TEXT,
  -- Optional display name for the outgoing `From:` (RFC 5322 name-addr, e.g.
  -- `Acme News <news@domain>`). NULL/empty sends the bare address.
  from_name       TEXT,
  reply_to_address TEXT,
  reply_to_author INTEGER NOT NULL DEFAULT 0 CHECK (reply_to_author IN (0,1)),
  -- Optional personalized header. Only {{subscriber_name}} is substituted.
  mail_merge_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mail_merge_enabled IN (0,1)),
  -- 1 personalizes placeholders in the incoming body; 0 prepends saved headers.
  mail_merge_incoming INTEGER NOT NULL DEFAULT 1 CHECK (mail_merge_incoming IN (0,1)),
  mail_merge_html TEXT,
  mail_merge_text TEXT,
  -- Optional per-newsletter email footer (HTML + plain text). NULL/empty falls
  -- back to the global DEFAULT_FOOTER_HTML / DEFAULT_FOOTER_TEXT settings. May
  -- contain {{unsubscribe_url}}, {{newsletter_name}}, {{email}} tokens; the
  -- consumer always guarantees an unsubscribe link (see shared/footer.ts).
  footer_html     TEXT,
  footer_text     TEXT,
  footer_incoming INTEGER NOT NULL DEFAULT 0 CHECK (footer_incoming IN (0,1)),
  -- Clean public identifier for the subscribe URL (/subscribe/<slug>). NULL
  -- until set; the unique index allows many NULLs.
  slug            TEXT,
  -- Per-newsletter switch: the public subscribe page only works when this is 1.
  allow_public_signup INTEGER NOT NULL DEFAULT 0,
  tracking_enabled INTEGER NOT NULL DEFAULT 0 CHECK (tracking_enabled IN (0,1)),
  -- Campaign workflow. require_approval: campaigns wait for a console admin's
  -- confirmation before sending (also enforced for every newsletter by the
  -- global CAMPAIGN_APPROVAL_REQUIRED setting).
  require_approval INTEGER NOT NULL DEFAULT 0 CHECK (require_approval IN (0,1)),
  -- Internal newsletter: no subscriber list, no public signup and no footer.
  -- The audience is the expansion of the mailing lists in
  -- newsletter_directory_lists, synced into `subscribers` (source 'directory')
  -- at ingestion. Once set to 1 it is permanent.
  is_internal     INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0,1)),
  directory_synced_at TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Newsletter names must be unique, case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletters_name ON newsletters(name COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletters_slug ON newsletters(slug);


-- Authors authorized to send a given newsletter by emailing the ingest worker.
-- Inbound email's `From:` header is checked against this table, scoped to the
-- recipient newsletter (case-insensitive).
CREATE TABLE IF NOT EXISTS authors (
  newsletter_id TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  email         TEXT NOT NULL COLLATE NOCASE,
  name          TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (newsletter_id, email)
);

-- The Google account whose access internal newsletters use to read mailing
-- lists (one per installation). Tokens are AES-GCM encrypted with the
-- GOOGLE_TOKEN_KEY secret (shared/google-oauth.ts).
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

-- Short-lived CSRF state of the "Connect Google account" flow.
CREATE TABLE IF NOT EXISTS google_oauth_state (
  state      TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  next       TEXT,
  created_at INTEGER NOT NULL
);

-- Mailing lists (group addresses) an internal newsletter expands into its audience.
CREATE TABLE IF NOT EXISTS newsletter_directory_lists (
  newsletter_id TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  address       TEXT NOT NULL COLLATE NOCASE,
  provider      TEXT NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (newsletter_id, address)
);

CREATE TABLE IF NOT EXISTS subscribers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  newsletter_id   TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  email           TEXT NOT NULL,
  first_name      TEXT,
  last_name       TEXT,
  full_name       TEXT GENERATED ALWAYS AS
                    (NULLIF(TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')), '')) VIRTUAL,
  tracking_consent    INTEGER NOT NULL DEFAULT 0 CHECK (tracking_consent IN (0,1)),
  tracking_consent_at TEXT,
  verified        INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','unsubscribed','bounced','complained')),
  subscribed_at   TEXT NOT NULL DEFAULT (datetime('now')),
  unsubscribed_at TEXT,
  bounce_count    INTEGER NOT NULL DEFAULT 0,
  -- Split counters. `bounce_count` is the combined lifetime total.
  -- hard  (permanent, non-7 5.x.x): suppress on HARD_BOUNCE_THRESHOLD (default 1).
  -- soft  (transient, 4.x.x / full mailbox): tracked but not yet auto-suppressed.
  -- block (policy, [45].7.x / reputation/blocklist): tracked, never auto-suppressed;
  --        the address is valid but a sending-policy issue prevented delivery.
  hard_bounce_count  INTEGER NOT NULL DEFAULT 0,
  soft_bounce_count  INTEGER NOT NULL DEFAULT 0,
  block_bounce_count INTEGER NOT NULL DEFAULT 0,
  -- Classification of the most recent bounce, for the UI: 'hard' | 'soft' |
  -- 'block', plus the raw RFC 3463 status code (e.g. '5.1.1').
  last_bounce_type  TEXT CHECK (last_bounce_type IN ('hard','soft','block')),
  last_bounce_code  TEXT,
  last_bounce_at  TEXT,
  token           TEXT NOT NULL,
  -- Double opt-in token, separate from `token` (the unsubscribe token). Set
  -- while a public signup is pending (verified=0); cleared on confirmation.
  confirm_token   TEXT,
  -- 'directory' rows belong to an internal newsletter and are maintained by the
  -- mailing-list sync (shared/directory.ts); 'local' rows are managed by hand or
  -- by public signup.
  source          TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local','directory')),
  directory_synced_at TEXT,
  UNIQUE (newsletter_id, email)
);
CREATE INDEX IF NOT EXISTS idx_subscribers_status ON subscribers(status);
CREATE INDEX IF NOT EXISTS idx_subscribers_newsletter ON subscribers(newsletter_id);

CREATE TABLE IF NOT EXISTS campaigns (
  id                      TEXT PRIMARY KEY,
  newsletter_id           TEXT NOT NULL DEFAULT 'default' REFERENCES newsletters(id),
  subject                 TEXT NOT NULL,
  html                    TEXT,
  text                    TEXT,
  sent_by                 TEXT NOT NULL,
  reply_to_address        TEXT,
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  status                  TEXT NOT NULL DEFAULT 'queued'
                            CHECK (status IN ('queued','sending','done','failed')),
  total_recipients        INTEGER NOT NULL DEFAULT 0,
  sent_count              INTEGER NOT NULL DEFAULT 0,
  failed_count            INTEGER NOT NULL DEFAULT 0,
  attachment_count        INTEGER NOT NULL DEFAULT 0,
  attachment_total_bytes  INTEGER NOT NULL DEFAULT 0,
  link_mode               INTEGER NOT NULL DEFAULT 0,
  -- While status = 'sending' (in progress, possibly for days): 'sending' while a
  -- batch is out for delivery, 'scheduled' while the rest waits for a later
  -- day's sending budget or a retry, 'paused' while sending is held after an
  -- account-level send error. Maintained by shared/dispatch.ts; NULL otherwise.
  delivery_state          TEXT CHECK (delivery_state IN ('sending','scheduled','paused')),
  -- When the campaign finished sending: the time of its last send. NULL until
  -- status = 'done'.
  completed_at            TEXT,
  -- Recipients when the campaign was created (total_recipients shrinks as
  -- subscribers leave before delivery), and the author's Message-ID for threading.
  recipients_at_start     INTEGER,
  source_message_id       TEXT,
  -- Author notifications. notify_author is 1 for campaigns created by ingest
  -- (0 for those that predate the feature, which are never announced late).
  -- start_notified_at: the
  -- "started" email was sent. complete_notify_at: when the "completed" email is
  -- due (3 hours after completion, so bounces have arrived); complete_notified_at:
  -- it was sent.
  notify_author           INTEGER NOT NULL DEFAULT 0 CHECK (notify_author IN (0,1)),
  start_notified_at       TEXT,
  complete_notify_at      TEXT,
  complete_notified_at    TEXT,
  -- When the dispatcher may start sending (approval time for approved
  -- campaigns); the dispatcher serves campaigns in this order.
  released_at             TEXT,
  -- Approval workflow (NULL when approval was not required). 'pending' waits for
  -- a console admin; 'approved' is decided but not yet released by the consumer;
  -- 'released' is sending/sent; 'rejected' and 'expired' never send. Campaigns
  -- awaiting approval have status 'queued' and no sends rows.
  approval_state          TEXT CHECK (approval_state IN ('pending','approved','released','rejected','expired')),
  approval_requested_at   TEXT,
  approval_expires_at     TEXT,
  approval_decided_by     TEXT,
  approval_decided_at     TEXT,
  approval_note           TEXT,
  approval_notified_at    TEXT,
  approval_outcome_notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_campaigns_newsletter ON campaigns(newsletter_id);
CREATE INDEX IF NOT EXISTS idx_campaigns_approval ON campaigns(approval_state) WHERE approval_state IS NOT NULL;

-- Campaign emails from an authenticated author that ingest refused (attachment
-- limits, message size). The consumer's sweep tells the author why, once.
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

CREATE TABLE IF NOT EXISTS attachments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id   TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  r2_key        TEXT NOT NULL,
  filename      TEXT NOT NULL,
  content_type  TEXT NOT NULL,
  size          INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  content_id    TEXT,
  disposition   TEXT NOT NULL DEFAULT 'attachment'
                  CHECK (disposition IN ('attachment','inline')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_attachments_campaign ON attachments(campaign_id);

CREATE TABLE IF NOT EXISTS sends (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id    TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  subscriber_id  INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','sent','failed','bounced')),
  queued_at      TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at        TEXT,
  error          TEXT,
  message_id     TEXT,
  -- Dispatch (shared/dispatch.ts). Every recipient gets a 'pending' row at
  -- ingest; the dispatcher claims due rows within the daily budget by setting
  -- batch_id/claimed_at and enqueues one message per batch. A transient send
  -- error releases the row (batch_id NULL) with attempts+1 and next_attempt_at.
  batch_id        TEXT,
  claimed_at      TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  -- 1 when the sent email had open/click tracking (global switch, newsletter
  -- setting and subscriber consent all on), 0 when not; NULL for sends recorded
  -- before this was tracked.
  tracked         INTEGER CHECK (tracked IN (0,1)),
  UNIQUE (campaign_id, subscriber_id)
);
CREATE INDEX IF NOT EXISTS idx_sends_campaign_status ON sends(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_sends_dispatch ON sends(status, batch_id, campaign_id);

-- Singleton dispatcher state. next_tick_at: when the single scheduled dispatch
-- message is due (ms), so only one is kept in the queue. locked_until: a short
-- lease so concurrent consumers don't both spend the daily budget.
-- paused_until/pause_reason: account-level send errors (rate or daily limit,
-- sending not ready) pause all dispatching until that time (ms).
CREATE TABLE IF NOT EXISTS dispatch_state (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  next_tick_at INTEGER,
  locked_until INTEGER,
  paused_until INTEGER,
  pause_reason TEXT,
  -- When the single scheduled notification/approval sweep message is due (ms).
  next_sweep_at INTEGER
);
INSERT OR IGNORE INTO dispatch_state (id) VALUES (1);

-- Global post-send bounce-check counter. The GraphQL delivery-failure query is
-- zone-wide (covers every campaign at once), so a single counter — not a
-- per-campaign schedule — drives the bounce worker. Whenever a campaign sends,
-- the worker tops `checks_to_go` back up to 18 (capped). The cron (every 10
-- min) runs one zone-wide sync while the counter is > 0 and decrements it,
-- giving ~3 hours of fast bounce coverage after the last send.
CREATE TABLE IF NOT EXISTS bounce_check_state (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  checks_to_go INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO bounce_check_state (id, checks_to_go) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id    TEXT REFERENCES campaigns(id) ON DELETE CASCADE,
  subscriber_id  INTEGER REFERENCES subscribers(id) ON DELETE SET NULL,
  type           TEXT NOT NULL
                   CHECK (type IN ('open','click','bounce','complaint','unsubscribe','download')),
  attachment_id  INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
  url            TEXT,
  ts             TEXT NOT NULL DEFAULT (datetime('now')),
  ua             TEXT,
  ip             TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_campaign_type ON events(campaign_id, type);

-- Application / pipeline activity log. Unlike `events` (recipient engagement),
-- this captures the campaign processing pipeline: ingest worker firing, queue
-- enqueue details, and consumer send activity. Written best-effort by the
-- workers (failures here never break the pipeline) and surfaced, merged with
-- engagement events, on the admin console's Logs page.
CREATE TABLE IF NOT EXISTS logs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             TEXT NOT NULL DEFAULT (datetime('now')),
  level          TEXT NOT NULL DEFAULT 'info'
                   CHECK (level IN ('debug','info','warn','error')),
  source         TEXT NOT NULL,   -- worker name: ingest|consumer|admin|bounce|tracker
  event          TEXT NOT NULL,   -- machine code e.g. 'ingest.received','queue.enqueued'
  campaign_id    TEXT,
  newsletter_id  TEXT,
  message        TEXT,            -- human-readable summary
  detail         TEXT             -- optional JSON blob
);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);
CREATE INDEX IF NOT EXISTS idx_logs_campaign ON logs(campaign_id);

-- Admin console users. Identity is provided by Cloudflare Access; this table
-- stores each user's role and per-user UI preferences (theme follows the user
-- across devices/browsers). On first login, if this table is empty the worker
-- promotes the authenticated Access user to super_admin (bootstrap); otherwise
-- a row is created/updated as the user is managed from the console.
--
--   * super_admin: full access to the application and global settings.
--   * admin:       scoped to the newsletters listed in admins_newsletters.
-- In case of conflict, super_admin wins.
CREATE TABLE IF NOT EXISTS admins (
  email      TEXT PRIMARY KEY COLLATE NOCASE,
  role       TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('super_admin','admin')),
  -- For role='admin' only: read_only (view) vs edit (manage content + admins).
  -- super_admins ignore this. New admins default to read_only.
  capability TEXT NOT NULL DEFAULT 'read_only' CHECK (capability IN ('read_only','edit')),
  theme      TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light','dark')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Newsletters an admin is allowed to manage (many-to-many). Super admins
-- ignore this table (they implicitly see every newsletter). Deleting a
-- newsletter removes its assignments; the application enforces that each
-- newsletter keeps at least one admin.
CREATE TABLE IF NOT EXISTS admins_newsletters (
  email         TEXT NOT NULL COLLATE NOCASE,
  newsletter_id TEXT NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (email, newsletter_id)
);
CREATE INDEX IF NOT EXISTS idx_admins_newsletters_newsletter
  ON admins_newsletters(newsletter_id);

-- Machine API access: Cloudflare Access service tokens allowed to call /api/v1.
-- newsletter_id '*' grants access to every newsletter (account scope).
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_clients_name ON api_clients(name COLLATE NOCASE);

-- Global runtime configuration, editable from the admin console's Settings
-- page. A row overrides the corresponding built-in default in
-- `shared/settings.ts` (SETTINGS_DEFAULTS); absent keys fall back to those
-- defaults. Only keys in that file's allow-list are honoured by workers.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Warmup is stateful and demand-driven (no fixed start date). A single row
-- (id=1) tracks where the sender is in the weekly ramp and caches the daily
-- sending quota read from the Cloudflare API once per UTC day.
--
--   day             : current warmup day (1-based, 1..WARMUP_DAYS); NULL until
--                     warmup starts (first time demand > 0 is observed).
--   day_started_at  : UTC 'YYYY-MM-DD' the current warmup day began. The day
--                     advances (demand > 0) once per calendar date change.
--   daily_cap       : last daily sending cap read from the Cloudflare API,
--                     normalized to a per-day figure. NULL until first read.
--   daily_cap_date  : UTC 'YYYY-MM-DD' the daily cap was read (refreshed once
--                     per day by the consumer before it processes the queue).
CREATE TABLE IF NOT EXISTS warmup_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  day             INTEGER,
  day_started_at  TEXT,
  daily_cap       INTEGER,
  daily_cap_date  TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO warmup_state (id, day, day_started_at) VALUES (1, NULL, NULL);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deployment_metadata (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS update_jobs (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, actor TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued', phase TEXT NOT NULL DEFAULT 'queued',
  release_json TEXT NOT NULL, digest TEXT NOT NULL, installed_version TEXT NOT NULL,
  credential TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  finished_at INTEGER, error TEXT, checkpoint TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS update_lock (id INTEGER PRIMARY KEY CHECK(id=1), job_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS update_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, phase TEXT NOT NULL,
  message TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS update_events_job ON update_events(job_id,id);
CREATE TABLE IF NOT EXISTS update_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, checked_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS update_intents (
  id TEXT PRIMARY KEY, release_id INTEGER NOT NULL, digest TEXT NOT NULL, version TEXT NOT NULL,
  actor TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
);
