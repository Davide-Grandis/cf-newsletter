// Central runtime configuration shared by every worker.
//
// Note: the empty-string entries in this file aren't unused. They're intentionally empty
//  because they're deployment-specific values that have no sensible built-in default
//  and must be set via the Settings page (or manually in D1).
//  The empty string just means "no code default; must be configured per deployment.
//
// Tunables are overridable at runtime via the D1 `settings` table, edited from
// the admin console's Settings page. Resolution order for any key is just two
// levels: D1 `settings` row -> built-in default below.
//
// `SETTINGS_DEFAULTS` is the single source of truth for every configurable
// value; workers do not declare these as deployment variables.
// Secrets and bindings — signing keys, API tokens, D1/R2/queue bindings —
// are NOT settings and are configured by the hosted installer.

export const SETTING_KEYS = [
  // -- Deployment & routing (group B) --
  'EMAIL_ROUTING_ZONE_ID',
  'BASE_DOMAIN',
  'DATA_LOCALITY',
  // -- Access / user management --
  // The Cloudflare Zero Trust Emails list the admin worker keeps in sync as
  // console users are added/removed, plus the account it lives in. A Cloudflare
  // Access policy references this list to guard the console; the worker only
  // edits list membership, never the policy itself. Non-sensitive identifiers;
  // the Zero Trust API token is a Worker Secret (CF_ZT_API_TOKEN), not a
  // setting. ACCESS_ACCOUNT_ID is required because lists are account-scoped.
  'ACCESS_ACCOUNT_ID',
  'ACCESS_LIST_ID',
  // The Zero Trust team domain and console Access application audience the
  // admin worker verifies Cf-Access-Jwt-Assertion tokens against
  // (workers/admin/src/access-jwt.ts). Recorded by the installer; empty means
  // token verification is inactive and the identity header alone is accepted.
  'ACCESS_TEAM_DOMAIN',
  'ACCESS_AUD',
  // Global toggle relaxing admin (non-super) permissions. Default OFF.
  // (Managing admins is no longer a global setting — it is governed per-admin
  // by the read-only/edit capability.)
  'ALLOW_ADMIN_NEWSLETTER_CRUD',
  'BRANDING_TEXT_COLOR',
  // -- Sending identity --
  'TRACKING_BASE_URL',
  // Global default email footer (HTML + plain text). A newsletter's own footer
  // overrides these; an empty newsletter footer inherits them. Supports the
  // {{unsubscribe_url}}, {{newsletter_name}} and {{email}} tokens.
  'DEFAULT_FOOTER_HTML',
  'DEFAULT_FOOTER_TEXT',
  // -- Campaign workflow --
  // Email the author when a campaign starts and, 3 hours after it finishes,
  // with its statistics. Always on while approval is required.
  'AUTHOR_NOTIFICATIONS_ENABLED',
  // Require a console admin's confirmation before any campaign is sent. Applies
  // to every newsletter and forces AUTHOR_NOTIFICATIONS_ENABLED on.
  'CAMPAIGN_APPROVAL_REQUIRED',
  // -- Tracking --
  'TRACKING_ENABLED',
  // -- Public signup --
  // Cloudflare Turnstile site key (public) for the public subscribe page. The
  // matching secret is a Worker Secret (TURNSTILE_SECRET_KEY), not a setting.
  // Protection stays off until the app has validated and deployed both keys.
  'TURNSTILE_ENABLED',
  'TURNSTILE_SITE_KEY',
  // -- Attachments --
  'MAX_ATTACHMENT_BYTES',
  'MAX_TOTAL_ATTACHMENT_BYTES',
  'MAX_ATTACHMENT_COUNT',
  'ALLOWED_MIME',
  'BLOCKED_EXTENSIONS',
  'ATTACHMENT_LINK_THRESHOLD_BYTES',
  // -- Batching & size limits --
  'BATCH_SIZE',
  'MAX_RAW_BYTES',
  // -- Retention --
  'RETENTION_DAYS',
  // -- Bounce handling --
  'HARD_BOUNCE_THRESHOLD',
  'SOFT_BOUNCE_THRESHOLD',
  // Rolling window (days) over which soft bounces accumulate. A soft bounce
  // older than this resets the soft counter, so transient failures self-heal.
  'SOFT_BOUNCE_WINDOW_DAYS',
  // After a campaign sends, the bounce worker runs a fixed burst of zone-wide
  // delivery-failure syncs (18 checks, 10 min apart ≈ 3 h) plus a daily safety
  // net. These cadences are hard-coded constants in the bounce worker, not
  // settings, since the GraphQL query is zone-wide (not per-campaign).
  // -- Warmup --
  // Warmup is always on and demand-driven (no start date). The daily cap follows
  // a geometric ramp from WARMUP_MIN_DAILY (day 1) to WARMUP_MAX_DAILY (day
  // WARMUP_DAYS) using V(t) = min × (max/min)^((t-1)/(days-1)). The Cloudflare
  // API quota is read once per UTC day; DAILY_CAP_FALLBACK is used when the
  // read fails. Warmup advances one day per calendar day with demand > 0.
  'WARMUP_MIN_DAILY',
  'WARMUP_MAX_DAILY',
  'WARMUP_DAYS',
  'DAILY_CAP_FALLBACK',
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

const ALLOWED = new Set<string>(SETTING_KEYS);

export function isSettingKey(k: string): k is SettingKey {
  return ALLOWED.has(k);
}

// Built-in defaults — the canonical source of truth for every configurable
// value. A D1 `settings` row overrides the value here; absent rows fall back
// to these. Change a default here and redeploy; do not seed D1 for defaults.
export const SETTINGS_DEFAULTS: Record<SettingKey, string> = {
  // No built-in default: the Email Routing zone is deployment-specific and is
  // configured exclusively via the D1 `settings` table (Settings page).
  EMAIL_ROUTING_ZONE_ID: '',
  // No built-in default: the sending domain is deployment-specific and lives
  // only in the D1 `settings` table, written by the installer.
  BASE_DOMAIN: '',
  DATA_LOCALITY: '',
  // Written by the installer. The list ID stays editable from the Settings
  // page (Deployment details tab) in case the Zero Trust list is recreated.
  ACCESS_ACCOUNT_ID: '',
  ACCESS_LIST_ID: '',
  ACCESS_TEAM_DOMAIN: '',
  ACCESS_AUD: '',
  ALLOW_ADMIN_NEWSLETTER_CRUD: 'false',
  BRANDING_TEXT_COLOR: '',
  TRACKING_BASE_URL: 'https://track.yourdomain.com',
  // Global default footer. Newsletters with an empty footer inherit these.
  // {{unsubscribe_url}} is always honoured; if a footer omits it the consumer
  // appends an unsubscribe line anyway. {{newsletter_name}}/{{email}} are
  // optional personalisation tokens.
  DEFAULT_FOOTER_HTML:
    '<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 12px">\n' +
    '<p style="font-size:14px;line-height:2.0;color:#64748b;margin:0">\n' +
    'You are receiving this email because you subscribed to {{newsletter_name}}.<br>\n' +
    'Click here to <a href="{{unsubscribe_url}}" style="color:#64748b">unsubscribe</a>.\n' +
    '</p>',
  DEFAULT_FOOTER_TEXT:
    '--\n' +
    'You are receiving this email because you subscribed to {{newsletter_name}}.\n' +
    'Unsubscribe: {{unsubscribe_url}}',
  AUTHOR_NOTIFICATIONS_ENABLED: 'false',
  CAMPAIGN_APPROVAL_REQUIRED: 'false',
  TRACKING_ENABLED: 'false',
  TURNSTILE_ENABLED: 'false',
  // Empty by default: set the Turnstile site key from the Settings page before
  // enabling Turnstile protection for public signup.
  TURNSTILE_SITE_KEY: '',
  MAX_ATTACHMENT_BYTES: '3145728',
  MAX_TOTAL_ATTACHMENT_BYTES: '10485760',
  MAX_ATTACHMENT_COUNT: '10',
  ALLOWED_MIME: 'image/*,application/pdf,text/plain,text/csv,application/zip',
  BLOCKED_EXTENSIONS: 'exe,js,bat,cmd,scr,com,vbs,ps1',
  ATTACHMENT_LINK_THRESHOLD_BYTES: '1048576',
  BATCH_SIZE: '100',
  MAX_RAW_BYTES: '5242880',
  RETENTION_DAYS: '90',
  HARD_BOUNCE_THRESHOLD: '1',
  SOFT_BOUNCE_THRESHOLD: '5',
  SOFT_BOUNCE_WINDOW_DAYS: '30',
  WARMUP_MIN_DAILY: '500',
  WARMUP_MAX_DAILY: '50000',
  WARMUP_DAYS: '30',
  DAILY_CAP_FALLBACK: '1000',
};

// Deployment values recorded by the installer. The settings API refuses to
// change them: they must match the API tokens, DNS/DKIM setup, Email Routing
// rules and links already sent to subscribers.
export const INSTALLER_LOCKED_SETTINGS: ReadonlySet<string> = new Set<SettingKey>([
  'BASE_DOMAIN',
  'EMAIL_ROUTING_ZONE_ID',
  'ACCESS_ACCOUNT_ID',
  'ACCESS_TEAM_DOMAIN',
  'ACCESS_AUD',
  'DATA_LOCALITY',
  'TRACKING_BASE_URL',
]);

/** From address for newsletters without a per-newsletter sender. */
export function defaultSender(baseDomain: string): string {
  return `newsletter@${baseDomain}`;
}

/** From address for console notifications (e.g. user added/removed). */
export function consoleSender(baseDomain: string): string {
  return `cf-newsletter-console@${baseDomain}`;
}

/**
 * Returns the effective tracker base URL.
 * If TRACKING_BASE_URL is empty or still the built-in placeholder default,
 * falls back to https://track.{baseDomain} — the standard deployment convention.
 */
export function resolveTrackingBaseUrl(trackingBaseUrl: string, baseDomain: string): string {
  const t = (trackingBaseUrl ?? '').trim().replace(/\/+$/, '');
  return (!t || t === 'https://track.yourdomain.com') && baseDomain
    ? `https://track.${baseDomain}`
    : t;
}

/**
 * Reads all overrides from the `settings` table. Returns a plain map of the
 * allow-listed keys that actually have a stored row. Tolerates a missing
 * table (returns an empty map) so workers keep running before the migration
 * is applied.
 */
export async function readStoredSettings(
  db: D1Database,
): Promise<Map<SettingKey, string>> {
  const out = new Map<SettingKey, string>();
  try {
    const { results } = await db
      .prepare('SELECT key, value FROM settings')
      .all<{ key: string; value: string }>();
    for (const row of results ?? []) {
      if (isSettingKey(row.key)) out.set(row.key, row.value);
    }
  } catch {
    // settings table not present yet -> env/defaults only.
  }
  return out;
}

/**
 * Returns a copy of `env` with the configurable keys resolved against the
 * `settings` table, falling back to the built-in defaults. Bindings and secrets
 * on `env` are preserved untouched; only allow-listed string keys are overlaid,
 * so the settings table can never inject a value for a binding or secret.
 */
export async function loadSettings<T extends object>(
  db: D1Database,
  env: T,
): Promise<T> {
  const stored = await readStoredSettings(db);
  const merged: Record<string, unknown> = { ...(env as Record<string, unknown>) };
  for (const key of SETTING_KEYS) {
    // Two-level resolution: D1 `settings` row -> built-in default.
    merged[key] = stored.get(key) ?? SETTINGS_DEFAULTS[key];
  }
  return merged as T;
}

/** Global campaign-approval switch (default off); only an explicit 'true' counts as on. */
export function approvalRequiredGlobally(env: object): boolean {
  return (env as { CAMPAIGN_APPROVAL_REQUIRED?: string }).CAMPAIGN_APPROVAL_REQUIRED === 'true';
}

/** Global author-notification switch (default off); on whenever approval is required globally. */
export function notificationsEnabledGlobally(env: object): boolean {
  return (env as { AUTHOR_NOTIFICATIONS_ENABLED?: string }).AUTHOR_NOTIFICATIONS_ENABLED === 'true' || approvalRequiredGlobally(env);
}

/** Whether campaigns of a newsletter need approval: the global switch or the newsletter's own. */
export function approvalRequired(env: object, newsletter: { require_approval?: number | null }): boolean {
  return approvalRequiredGlobally(env) || newsletter.require_approval === 1;
}

/** Whether a newsletter's authors are notified: global switch, or the newsletter's approval-coupled flag. */
export function authorsNotified(env: object, newsletter: { require_approval?: number | null; notify_authors?: number | null }): boolean {
  return notificationsEnabledGlobally(env) || newsletter.notify_authors === 1 || approvalRequired(env, newsletter);
}

/** The global open/click tracking switch; anything but an explicit 'false' counts as on, default off. */
export function trackingEnabledGlobally(env: object): boolean {
  return ((env as { TRACKING_ENABLED?: string }).TRACKING_ENABLED ?? 'false') !== 'false';
}
