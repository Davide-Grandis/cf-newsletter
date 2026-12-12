// Admin Worker
//
// Serves a static SPA from the [assets] binding for the GUI, and exposes a
// JSON API under /api/* for it (and curl/scripts) to call. Anything that is
// not /api/* falls through to the static assets.
//
// Authentication: this worker MUST be deployed behind a Cloudflare Access
// application. Access authenticates the user at the edge and injects the
// `Cf-Access-Authenticated-User-Email` header on every request that reaches
// the worker. We treat the presence of that header as proof of authentication;
// requests without it are rejected with 401. No bearer token, no shared
// secret — Access is the only gate.

import { EmailMessage } from 'cloudflare:email';
import type { Updater } from '../../updater/src/index';
import { boundedBytes } from '../../../shared/update-release';
import { bindingQuery } from '../../../shared/update-state';
import { changeTurnstile, turnstileStatus, TurnstileError } from '../../../shared/turnstile';
import initialHelpDocument from '../../../docs/help.md';
import {
  readWarmupConfig,
  appliedDailyCap,
  dayStartSql,
  type WarmupState,
} from '../../../shared/warmup';
import { buildEmail, sanitizeDisplayName, senderAddress, textToHtml, type AttachmentPart } from '../../../shared/mime';
import { estimateForCampaign } from '../../../shared/estimate-db';
import { requestSweep } from '../../../shared/approval';
import { reviewContent } from '../../../shared/link-review';
import { consoleAccessEmail } from './access-email';
import { verifiedAccessRequest } from './access-jwt';
import { handleV1, levelFor, type ApiPrincipal } from './api-v1';
import { handleApiAccess } from './api-access';
import { sanitizeFooterHtml } from '../../../shared/footer';
import { sanitizeMailMergeHtml, MAIL_MERGE_HTML_MAX, MAIL_MERGE_TEXT_MAX } from '../../../shared/mail-merge';
import {
  approvalRequiredGlobally,
  consoleSender,
  defaultSender,
  INSTALLER_LOCKED_SETTINGS,
  loadSettings,
  readStoredSettings,
  resolveTrackingBaseUrl,
  SETTING_KEYS,
  trackingEnabledGlobally,
  SETTINGS_DEFAULTS,
  isSettingKey,
} from '../../../shared/settings';
import { countSentSince, computeDemand, loadWarmupState, writeLog } from '../../../shared/db';
import {
  GoogleAuthError,
  completeConnection,
  buildAuthUrl as buildGoogleAuthUrl,
  consumeOAuthState,
  createOAuthState,
  deleteConnection,
  getConnectionInfo,
} from '../../../shared/google-oauth';
import {
  DirectoryError,
  applyDirectoryMembers,
  directoryAuth,
  directoryConfigured,
  expandLists,
  googleProviderFromEnv,
  listDirectoryLists,
  normalizeListAddress,
  type DirectorySecrets,
} from '../../../shared/directory';
import type { QueueMessage } from '../../../shared/types';
import { EMAIL_SETTING_FIELDS, INGESTION_CONFLICT, NEWSLETTER_BEING_INGESTED_SQL, NEWSLETTER_BEING_SENT_SQL, SENDING_CONFLICT } from '../../../shared/ingestion';

const DIRECTORY_MAX_LISTS = 20;

export interface Env extends DirectorySecrets {
  UPDATER?: Service<Updater>;
  DB: D1Database;
  ASSETS: Fetcher;
  // R2 bucket holding GUI media (logos, header images). Served read-only
  // under /media/*. The whole worker sits behind Cloudflare Access, so
  // these objects are only reachable by authenticated operators.
  ASSETS_R2: R2Bucket;
  ARCHIVE: R2Bucket;
  APP_VERSION?: string;
  APP_COMMIT?: string;
  APP_RELEASED_AT?: string;
  // Warmup settings — kept in sync with the consumer worker so the admin GUI
  // can show the weekly schedule and current progression.
  WARMUP_SCHEDULE?: string;
  DAILY_CAP_FALLBACK?: string;
  // Email Routing automation. When a newsletter is created/renamed/deleted the
  // admin worker keeps a matching Email Routing rule in sync so its
  // `inbound_address` is forwarded to the ingest worker. Best-effort: if these
  // are unset, newsletter CRUD still works and the API returns a warning.
  CF_API_TOKEN?: string; // secret — runtime automation, including Turnstile and tracker configuration
  // secret — account-scoped token with "Zone: Read", used only to look up the
  // Email Routing zone id from BASE_DOMAIN when the sending domain is saved.
  CF_READ_API_TOKEN?: string;
  EMAIL_ROUTING_ZONE_ID?: string; // zone id for the newsletter domain (auto-resolved from BASE_DOMAIN)
  BASE_DOMAIN?: string; // newsletter domain, e.g. for inbound-address hints
  // Console user management. The worker keeps the Cloudflare Access Emails list
  // (ACCESS_LIST_ID) in sync as console users are added/removed. Best-effort:
  // if the token is unset, user CRUD still works and the API returns a warning.
  CF_ZT_API_TOKEN?: string; // secret — account token with "Zero Trust: Edit"
  ACCESS_ACCOUNT_ID?: string; // resolved from settings (Zero Trust lists are account-scoped)
  ACCESS_AUD?: string; // resolved from settings (audience of the console's Access application)
  ACCESS_LIST_ID?: string; // resolved from settings (Zero Trust Emails list id)
  ALLOW_ADMIN_NEWSLETTER_CRUD?: string; // 'true' | 'false' (settings toggle)
  BRANDING_TEXT_COLOR?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_ENABLED?: string;
  TRACKING_BASE_URL?: string;
  // Used to email a newly added console user a heads-up. Best-effort: if the
  // binding or sender is missing, user creation still succeeds with a warning.
  SEND_EMAIL?: SendEmail; // Cloudflare Email Sending binding
  // Producer for the queue the consumer reads: wakes the consumer after an
  // approval decision. Absent on installations not yet updated to bind it.
  QUEUE?: Queue<QueueMessage>;
  CAMPAIGN_APPROVAL_REQUIRED?: string; // 'true' | 'false' (settings toggle)
}

// Displayed campaign status: an in-progress campaign (status 'sending', which
// can last days, see shared/dispatch.ts) shows its delivery_state: 'sending'
// while a batch is out for delivery, 'scheduled' while the rest waits for a
// later day's budget or a retry, 'paused' after an account-level send error.
// A campaign held for approval shows its approval state instead.
const CAMPAIGN_STATUS_SQL =
  "CASE WHEN c.approval_state IN ('pending','approved','rejected','expired') THEN c.approval_state " +
  "WHEN c.status = 'sending' AND c.delivery_state IS NOT NULL THEN c.delivery_state ELSE c.status END";

// Recipients of a campaign. One that waits for approval (or was approved but
// not yet released) has none recorded, so it shows the subscribers it would go
// to now; every other campaign shows its recorded total.
const CAMPAIGN_RECIPIENTS_SQL =
  "CASE WHEN c.approval_state IN ('pending','approved') THEN " +
  "(SELECT COUNT(*) FROM subscribers s WHERE s.newsletter_id = c.newsletter_id AND s.status = 'active' AND s.confirm_token IS NULL) " +
  "ELSE c.total_recipients END";

// When a campaign started sending: its release (approval time, for approved
// campaigns), and nothing while it waits for approval or if it was never approved.
const CAMPAIGN_STARTED_SQL =
  "CASE WHEN c.approval_state IN ('pending','approved','rejected','expired') THEN NULL ELSE COALESCE(c.released_at, c.created_at) END";

// Work limits that keep every operation inside a Worker invocation (D1: 1000 queries per invocation;
// a db.batch() counts as one, bound parameters per statement: 100).
const IMPORT_MAX_ROWS = 50_000;
const IMPORT_BATCH = 100;
const EXPORT_PAGE_ROWS = 2000;
const DELETE_SLICE_ROWS = 5000;
const MAX_DELETE_SLICES = 300;

const BRANDING_LOGO_KEY = 'branding/logo';
const MAX_BRANDING_LOGO_BYTES = 256 * 1024;

async function brandingLogoUrl(bucket: R2Bucket): Promise<string | null> {
  const logo = await bucket.head(BRANDING_LOGO_KEY);
  return logo ? `/media/${BRANDING_LOGO_KEY}?v=${encodeURIComponent(logo.version)}` : null;
}

interface SubscriberPatch {
  first_name?: string;
  last_name?: string | null;
  tracking_consent?: boolean;
  status?: 'active' | 'unsubscribed' | 'bounced' | 'complained';
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // Public API health probe (no auth) so the SPA can detect a misconfigured
    // bearer token vs. a wrong URL.
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return Response.json({ ok: true });
    }

    // Machine API: Access service tokens, accepted only on /api/v1 and only
    // after their own strict verification (see api-v1.ts).
    if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
      return handleV1(req, env.DB, ctx, (request, principal) => handleApi(request, env, new URL(request.url), principal));
    }

    // Console API requests must carry Cloudflare Access's identity: the header
    // Access injects at the edge, backed by a valid Access token for this
    // console's application (see access-jwt.ts). Without it the request did
    // not transit Access, so no API data is served.
    if (url.pathname.startsWith('/api/') && !await verifiedAccessRequest(req, env.DB)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    // Identity probe: reflects the Cloudflare Access headers the edge injects
    // when the worker is published behind an Access application.
    if (req.method === 'GET' && url.pathname === '/api/me') {
      const rawEmail = req.headers.get('cf-access-authenticated-user-email');
      const name = req.headers.get('cf-access-authenticated-user-name');
      const email = rawEmail ? rawEmail.toLowerCase() : '';
      // Resolve role + scope (this also performs the empty-table super_admin
      // bootstrap). `null` means authenticated by Access but not provisioned.
      const auth = email ? await resolveUser(env.DB, email) : null;
      // Stored UI preference (null when no admin row exists yet — the client
      // then seeds it via PUT /api/preferences with its detected OS theme).
      let theme: string | null = null;
      // Each assigned newsletter carries the admin's capability (read_only/edit).
      // Capability is per-admin, so every entry shares the same value; the SPA
      // uses it to hide mutating controls for read-only admins.
      let newsletters: Array<{ id: string; name: string; capability: Capability }> = [];
      if (auth) {
        const row = await env.DB
          .prepare('SELECT theme FROM admins WHERE email = ?')
          .bind(email)
          .first<{ theme: string }>();
        theme = row?.theme ?? null;
        if (auth.role === 'admin') {
          const { results } = await env.DB
            .prepare(
              'SELECT n.id, n.name FROM admins_newsletters an ' +
                'JOIN newsletters n ON n.id = an.newsletter_id ' +
                'WHERE an.email = ? ORDER BY n.name COLLATE NOCASE',
            )
            .bind(email)
            .all<{ id: string; name: string }>();
          newsletters = (results ?? []).map((n) => ({ ...n, capability: auth.capability }));
        }
      }
      const cfg = await loadSettings(env.DB, env);
      const deployment = await env.DB.prepare("SELECT key, value FROM deployment_metadata WHERE key IN ('product_version', 'product_commit', 'product_installed_at')")
        .all<{ key: string; value: string }>();
      const metadata = new Map((deployment.results ?? []).map(({ key, value }) => [key, value]));
      // Startup self-heal: silently reconcile the Access login list with the
      // admins table (D1 authoritative) on every sign-in. Runs in the
      // background so it never delays the response, and is best-effort — any
      // API failure is swallowed (the list simply stays as-is until next load).
      if (email && listSyncReady(cfg)) {
        ctx.waitUntil(reconcileAccessList(cfg).catch(() => {}));
      }
      return Response.json({
        email: rawEmail ?? null,
        name: name ?? null,
        theme,
        branding_text_color: cfg.BRANDING_TEXT_COLOR ?? '',
        branding_logo_url: await brandingLogoUrl(env.ASSETS_R2),
        role: auth?.role ?? null,
        newsletters,
        // Authenticated via Access but no role yet (system already bootstrapped).
        no_access: Boolean(email) && !auth,
        allow_admin_newsletter_crud: cfg.ALLOW_ADMIN_NEWSLETTER_CRUD === 'true',
        tracking_enabled: trackingEnabledGlobally(cfg),
        approval_required: approvalRequiredGlobally(cfg),
        // Non-sensitive deployment values the SPA needs even for admins (who
        // cannot read the super_admin-only /api/settings): the sending domain
        // and the default sender, used by the newsletter create/edit forms.
        base_domain: cfg.BASE_DOMAIN ?? '',
        from_address: cfg.BASE_DOMAIN ? defaultSender(cfg.BASE_DOMAIN) : '',
        // The resolved global default footer, so the newsletter footer editor
        // can show what an empty (inherited) footer will actually send. The
        // stored HTML is already sanitized on save; sanitize again defensively.
        default_footer_html: sanitizeFooterHtml(
          (cfg as unknown as Record<string, string | undefined>).DEFAULT_FOOTER_HTML ?? '',
        ),
        default_footer_text: (cfg as unknown as Record<string, string | undefined>).DEFAULT_FOOTER_TEXT ?? '',
        // Public base URL of the tracker worker (hosts the subscribe/verify
        // pages). Not sensitive — it already appears in every email's links.
        // Used by the console to show each newsletter's public subscribe URL.
        tracking_base_url: resolveTrackingBaseUrl(
          (cfg as unknown as Record<string, string | undefined>).TRACKING_BASE_URL ?? '',
          cfg.BASE_DOMAIN ?? '',
        ),
        protected_by_access: Boolean(rawEmail),
        // Whether the Cloudflare Access login settings (account + list IDs) are
        // configured. Used by the SPA to nudge a super_admin to finish setup.
        access_configured: Boolean(cfg.ACCESS_ACCOUNT_ID && cfg.ACCESS_LIST_ID),
        app_version: env.APP_VERSION ?? null,
        app_commit: env.APP_COMMIT ?? null,
        app_released_at: env.APP_RELEASED_AT ?? null,
        app_installed_at: env.APP_VERSION && env.APP_COMMIT && metadata.get('product_version') === env.APP_VERSION && metadata.get('product_commit') === env.APP_COMMIT
          ? metadata.get('product_installed_at') ?? null : null,
      });
    }

    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, env, url);
    }

    // GUI media served from the R2 bucket (logos, header images). Uses /media/
    // rather than /assets/ to avoid colliding with the Vite-built SPA bundle
    // that lives under /assets/.
    if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
      return await serveMedia(req, env, url);
    }

    // SPA static assets (with SPA fallback configured by the hosted installer).
    return env.ASSETS.fetch(req);
  },
};

// Settings that must be non-negative integers (stored as strings).
const NUMERIC_SETTINGS = new Set<string>([
  'MAX_ATTACHMENT_BYTES',
  'MAX_TOTAL_ATTACHMENT_BYTES',
  'MAX_ATTACHMENT_COUNT',
  'ATTACHMENT_LINK_THRESHOLD_BYTES',
  'BATCH_SIZE',
  'MAX_RAW_BYTES',
  'RETENTION_DAYS',
  'HARD_BOUNCE_THRESHOLD',
  'SOFT_BOUNCE_THRESHOLD',
  'DAILY_CAP_FALLBACK',
]);

// Settings that must be the string 'true' or 'false'.
const BOOLEAN_SETTINGS = new Set<string>([
  'TRACKING_ENABLED',
  'ALLOW_ADMIN_NEWSLETTER_CRUD',
  'CAMPAIGN_APPROVAL_REQUIRED',
]);

// Returns an error message if `val` is invalid for `key`, else null.
function validateSetting(key: string, val: string): string | null {
  if (NUMERIC_SETTINGS.has(key)) {
    return /^\d+$/.test(val.trim()) ? null : 'must be a non-negative integer';
  }
  if (BOOLEAN_SETTINGS.has(key)) {
    return val === 'true' || val === 'false' ? null : "must be 'true' or 'false'";
  }
  if (key === 'WARMUP_MIN_DAILY' || key === 'WARMUP_MAX_DAILY' || key === 'WARMUP_DAYS') {
    return /^\d+$/.test(val.trim()) && Number(val.trim()) > 0
      ? null
      : 'must be a positive integer';
  }
  if (key === 'BRANDING_TEXT_COLOR') {
    return val === '' || /^#[0-9a-fA-F]{6}$/.test(val) ? null : 'must be a six-digit hex color (e.g. #2563eb)';
  }
  if (key === 'ACCESS_LIST_ID') {
    // Zero Trust list IDs are UUIDs. Empty disables list sync.
    return val === '' ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)
      ? null
      : 'must be a UUID, e.g. 9fb38537-341d-4c22-a62f-e868f47b9736 (or empty to disable sync)';
  }
  return null; // free-form string keys
}

// Validates a per-newsletter sender. Accepts either "local@domain" or a
// display-name form 'Name <local@domain>'. The mailbox domain must match the
// configured sending domain (`BASE_DOMAIN`) so SPF/DKIM/DMARC stays aligned.
// Returns the normalized header string, or an error message.
function validateFromAddress(
  raw: string,
  baseDomain: string | undefined,
): { value: string } | { error: string } {
  const input = raw.trim();
  const m = /<([^>]+)>\s*$/.exec(input);
  const addr = (m ? m[1]! : input).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
    return { error: 'valid from_address required' };
  }
  const domain = addr.slice(addr.indexOf('@') + 1);
  if (baseDomain && domain !== baseDomain.toLowerCase()) {
    return { error: `from_address must be on @${baseDomain}` };
  }
  // Preserve a display name if provided (e.g. 'News <news@domain>').
  if (m) {
    const name = input.slice(0, input.lastIndexOf('<')).trim();
    return { value: name ? `${name} <${addr}>` : addr };
  }
  return { value: addr };
}

const FROM_NAME_MAX = 64;

// Optional sender display name (RFC 5322 display-name). Control characters and
// repeated whitespace are collapsed; empty clears it.
function normalizeFromName(value: unknown): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string') return { error: 'sender name must be a string' };
  const name = sanitizeDisplayName(value);
  if (name.length > FROM_NAME_MAX) return { error: `Sender name is too long. Max length is ${FROM_NAME_MAX} characters.` };
  return { value: name || null };
}

function normalizeReplyToAddress(value: unknown): { value: string | null } | { error: string } {
  if (value === undefined || value === null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: 'Invalid input, please add a valid email address.' };
  const address = value.trim().toLowerCase();
  if (!address) return { value: null };
  if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    return { error: 'Invalid input, please add a valid email address.' };
  }
  return { value: address };
}

// Per-newsletter footer limits. Generous, but bounded so a runaway value can't
// bloat every outgoing message.
const FOOTER_HTML_MAX = 20000;
const FOOTER_TEXT_MAX = 5000;

// Normalizes a footer_html input from the API: null/empty clears it (inherits
// the global default); a string is length-checked and sanitized to the
// allow-list. Returns the value to store or an error.
function normalizeFooterHtml(v: unknown): { value: string | null } | { error: string } {
  if (v === undefined) return { value: null };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string') return { error: 'footer_html must be a string' };
  if (v.length > FOOTER_HTML_MAX) return { error: `footer_html too long (max ${FOOTER_HTML_MAX} chars)` };
  return { value: sanitizeFooterHtml(v) };
}

function normalizeFooterText(v: unknown): { value: string | null } | { error: string } {
  if (v === undefined) return { value: null };
  if (v === null || v === '') return { value: null };
  if (typeof v !== 'string') return { error: 'footer_text must be a string' };
  if (v.length > FOOTER_TEXT_MAX) return { error: `footer_text too long (max ${FOOTER_TEXT_MAX} chars)` };
  return { value: v };
}

// -------- public signup: slugs --------

// Public subscribe slugs: lowercase, URL-safe, used in /subscribe/<slug>.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SLUG_MAX = 64;

// Derives a URL-safe slug from arbitrary text (e.g. a newsletter name):
// lowercases, strips accents, replaces runs of non-alphanumerics with a single
// hyphen and trims hyphens. May return '' if the input has no usable chars.
function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

// Returns a slug derived from `base` that is unique across newsletters,
// appending -2, -3, … on collision. `excludeId` skips the newsletter being
// updated. Falls back to a random suffix if `base` slugifies to empty.
async function uniqueSlug(env: Env, base: string, excludeId?: string): Promise<string> {
  let root = slugify(base);
  if (!root) root = `nl-${crypto.randomUUID().slice(0, 8)}`;
  for (let i = 1; i < 100; i++) {
    const candidate = i === 1 ? root : `${root}-${i}`;
    const clash = await env.DB
      .prepare('SELECT 1 FROM newsletters WHERE slug = ? AND id <> ? LIMIT 1')
      .bind(candidate, excludeId ?? '')
      .first();
    if (!clash) return candidate;
  }
  return `${root}-${crypto.randomUUID().slice(0, 8)}`;
}

// -------- authorization (roles + per-newsletter scope) --------
//
// Cloudflare Access authenticates the user (the edge injects the email header,
// verified in fetch()). This layer adds authorization: it resolves the email
// to a role and, for admins, the set of newsletters they may manage.
//
//   * super_admin: full access to the app and global settings.
//   * admin:       confined to the newsletters in `admins_newsletters`.
//
// Bootstrap guardrail: if the `admins` table is empty, the first authenticated
// user is promoted to super_admin. Once any admin exists, an authenticated but
// unprovisioned email gets no access (403).

type Role = 'super_admin' | 'admin';

type Capability = 'read_only' | 'edit';

interface Auth {
  email: string;
  role: Role;
  // For role='admin': read_only vs edit (see migration 0010). super_admins are
  // always treated as 'edit'. Per-admin, so it applies to all their newsletters.
  capability: Capability;
  // Newsletter ids an admin may manage. Empty for super_admin (sees all).
  newsletterIds: string[];
}

async function resolveUser(db: D1Database, email: string): Promise<Auth | null> {
  if (!email) return null;
  const row = await db
    .prepare('SELECT role, capability FROM admins WHERE email = ?')
    .bind(email)
    .first<{ role: Role; capability: Capability | null }>();
  if (row) {
    if (row.role === 'super_admin')
      return { email, role: 'super_admin', capability: 'edit', newsletterIds: [] };
    const { results } = await db
      .prepare('SELECT newsletter_id FROM admins_newsletters WHERE email = ?')
      .bind(email)
      .all<{ newsletter_id: string }>();
    return {
      email,
      role: 'admin',
      capability: row.capability === 'edit' ? 'edit' : 'read_only',
      newsletterIds: (results ?? []).map((r) => r.newsletter_id),
    };
  }
  // Unprovisioned email: only auto-create a super_admin when no admin exists.
  const cnt = await db.prepare('SELECT COUNT(*) AS n FROM admins').first<{ n: number }>();
  if ((cnt?.n ?? 0) === 0) {
    await db
      .prepare(
        "INSERT INTO admins (email, role) VALUES (?, 'super_admin') " +
          "ON CONFLICT(email) DO UPDATE SET role = 'super_admin', updated_at = datetime('now')",
      )
      .bind(email)
      .run();
    return { email, role: 'super_admin', capability: 'edit', newsletterIds: [] };
  }
  return null;
}

function forbidden(): Response {
  return Response.json({ error: 'forbidden' }, { status: 403 });
}

// Comma-separated '?' placeholders for an `IN (...)` clause.
function inPlaceholders(n: number): string {
  return new Array(n).fill('?').join(',');
}

// Enforces "each newsletter must keep >= 1 admin". Given an email whose
// assignments are being removed (all of them, or all except those in `keep`),
// returns the ids of newsletters that would be left with no assigned admin.
// super_admins are intentionally not counted: the invariant is about explicit
// per-newsletter admin assignments.
async function newslettersWithSoleAdmin(
  db: D1Database,
  email: string,
  keep: Set<string> = new Set(),
): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT newsletter_id FROM admins_newsletters WHERE email = ?')
    .bind(email)
    .all<{ newsletter_id: string }>();
  const out: string[] = [];
  for (const r of results ?? []) {
    if (keep.has(r.newsletter_id)) continue; // assignment is being retained
    const cnt = await db
      .prepare('SELECT COUNT(*) AS n FROM admins_newsletters WHERE newsletter_id = ?')
      .bind(r.newsletter_id)
      .first<{ n: number }>();
    if ((cnt?.n ?? 0) <= 1) out.push(r.newsletter_id);
  }
  return out;
}

async function handleApi(req: Request, rawEnv: Env, url: URL, principal?: ApiPrincipal): Promise<Response> {
  const p = url.pathname;
  const m = req.method;

  // Resolve configurable settings against the D1 `settings` table so routing,
  // quota and any other reads use the operator-edited values. `rawEnv` keeps
  // the original env vars (used to show per-key defaults on the Settings page).
  const env = await loadSettings(rawEnv.DB, rawEnv);

  // Resolve the caller's role + newsletter scope. Access already proved the
  // identity; here we decide what they may do. An unprovisioned user (once the
  // system has a super_admin) is rejected.
  // A machine principal (API token) is only ever accepted for newsletter
  // routes; its grants replace the role/scope lookup below.
  if (principal && p !== '/api/newsletters' && !p.startsWith('/api/newsletters/')) return forbidden();
  const email = principal ? `api:${principal.name}` : (req.headers.get('cf-access-authenticated-user-email') ?? '').toLowerCase();
  const auth: Auth | null = principal
    ? { email, role: 'admin', capability: 'read_only', newsletterIds: [...principal.newsletters.keys()] }
    : await resolveUser(rawEnv.DB, email);
  if (!auth) return forbidden();
  const isSuper = auth.role === 'super_admin';
  // Sees every newsletter: super admins and tokens with an account-level grant.
  const seesAll = isSuper || principal?.account != null;
  if (p === '/api/api-access' || p.startsWith('/api/api-access/')) {
    const deny = async (reason: string) => {
      if (m !== 'GET') await writeLog(env.DB, { level: 'warn', source: 'api', event: 'access_denied', message: `${m} ${p} refused: ${reason} (by ${email})`, detail: { by: email, method: m, path: p, reason } });
    };
    if (!isSuper) { await deny('not a super admin'); return forbidden(); }
    if (m !== 'GET' && (req.headers.get('origin') !== url.origin || req.headers.get('x-requested-with') !== 'XMLHttpRequest')) {
      await deny('request did not originate from the console');
      return Response.json({ error: 'API access changes must originate from this console.' }, { status: 403 });
    }
    return handleApiAccess(req, p, { db: rawEnv.DB, token: rawEnv.CF_ZT_API_TOKEN, account: env.ACCESS_ACCOUNT_ID, aud: env.ACCESS_AUD, actor: email });
  }
  if (p === '/api/settings/turnstile') {
    if (!isSuper) return forbidden();
    const headers = { 'cache-control': 'no-store' };
    const query = bindingQuery(rawEnv.DB);
    let hostname = '';
    try { hostname = new URL(resolveTrackingBaseUrl(env.TRACKING_BASE_URL ?? '', env.BASE_DOMAIN ?? '')).hostname; } catch {}
    const runtimeToken = rawEnv.CF_API_TOKEN || rawEnv.CF_READ_API_TOKEN;
    if (m === 'GET') return Response.json(await turnstileStatus(query, env.ACCESS_ACCOUNT_ID ?? '', hostname, runtimeToken), { headers });
    if (m !== 'PUT') return Response.json({ error: 'Method not allowed.' }, { status: 405, headers });
    if (req.headers.get('origin') !== url.origin || req.headers.get('x-requested-with') !== 'XMLHttpRequest') {
      return Response.json({ error: 'Turnstile changes must originate from this console.' }, { status: 403, headers });
    }
    try {
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(new Response(req.body), 2048))) as {
        enabled: boolean; siteKey?: string; confirmDelete?: boolean;
      };
      if (!runtimeToken) throw new TurnstileError('The stored runtime API token is missing. Configure CF_API_TOKEN on the admin Worker with Account: Turnstile Edit and Workers Scripts Edit.', 503);
      if (body.enabled && (!hostname || hostname === 'track.yourdomain.com')) throw new TurnstileError('Configure the tracking hostname before enabling Turnstile.');
      await changeTurnstile(query, {
        enabled: body.enabled, siteKey: body.siteKey, confirmDelete: body.confirmDelete,
        token: runtimeToken, account: env.ACCESS_ACCOUNT_ID ?? '', hostname,
      });
      return Response.json({ ok: true }, { headers });
    } catch (error) {
      return Response.json({ error: error instanceof TurnstileError ? error.message : 'Turnstile setup could not be completed. Refresh its status and retry.' }, {
        status: error instanceof TurnstileError ? error.status : 400, headers,
      });
    }
  }
  if (p === '/api/updates' || p.startsWith('/api/updates/')) {
    if (!isSuper) return forbidden();
    if (!rawEnv.UPDATER) return Response.json({ error: 'Run the hosted updater once to provision the updater Worker.' }, { status: 503 });
    if (m !== 'GET' && (req.headers.get('origin') !== url.origin || req.headers.get('x-requested-with') !== 'XMLHttpRequest')) {
      return Response.json({ error: 'Update requests must originate from this console.' }, { status: 403 });
    }
    if (m !== 'GET' && Number(req.headers.get('content-length') ?? 0) > 4096) return Response.json({ error: 'Request too large.' }, { status: 413 });
    try {
      if (p === '/api/updates' && m === 'GET') return Response.json(await rawEnv.UPDATER.status(), { headers: { 'cache-control': 'no-store' } });
      if (p === '/api/updates/check' && m === 'POST') return Response.json(await rawEnv.UPDATER.status(true), { headers: { 'cache-control': 'no-store' } });
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(new Response(req.body), 4096))) as { releaseId?: number; digest?: string; jobId?: string };
      if (p === '/api/updates/intent' && m === 'POST') {
        return Response.json(await rawEnv.UPDATER.intent({ releaseId: Number(body.releaseId), digest: String(body.digest ?? '') }, email), { headers: { 'cache-control': 'no-store' } });
      }
      if (p === '/api/updates/abandon' && m === 'POST' && typeof body.jobId === 'string') return Response.json(await rawEnv.UPDATER.abandon(body.jobId, email));
      return Response.json({ error: 'Not found.' }, { status: 404 });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'Update operation failed.' }, { status: 400, headers: { 'cache-control': 'no-store' } });
    }
  }
  // Google account used by internal newsletters to read mailing lists (one per installation).
  // Connecting is a browser round trip, so these are plain GET navigations under Access.
  if (p.startsWith('/api/integrations/google/')) {
    if (!isSuper) return forbidden();
    const back = (next: string, flag: string) => Response.redirect(`${url.origin}${next}${next.includes('?') ? '&' : '?'}${flag}`, 302);
    const safeNext = (raw: string | null) => (raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/newsletters');
    const redirectUri = `${url.origin}/api/integrations/google/callback`;
    if (p === '/api/integrations/google/connect' && m === 'GET') {
      try {
        const state = await createOAuthState(env.DB, email, safeNext(url.searchParams.get('next')));
        return Response.redirect(buildGoogleAuthUrl(env, redirectUri, state), 302);
      } catch (err) {
        return Response.json({ error: err instanceof GoogleAuthError ? err.message : 'Could not start the Google connection.' }, { status: 503 });
      }
    }
    if (p === '/api/integrations/google/callback' && m === 'GET') {
      const consumed = await consumeOAuthState(env.DB, url.searchParams.get('state') ?? '');
      const next = safeNext(consumed?.next ?? null);
      if (url.searchParams.get('error')) return back(next, 'google=denied');
      if (!consumed || consumed.email !== email) return back(next, 'google=invalid_state');
      const code = url.searchParams.get('code');
      if (!code) return back(next, 'google=missing_code');
      try {
        await completeConnection(env, env.DB, email, code, redirectUri);
        await writeLog(env.DB, { source: 'admin', event: 'admin.google_connected', message: `Google account connected by ${email}`, detail: { by: email } });
        return back(next, 'google=connected');
      } catch (err) {
        await writeLog(env.DB, { level: 'warn', source: 'admin', event: 'admin.google_connect_failed', message: `Google connection by ${email} failed: ${(err as Error).message}`, detail: { by: email } });
        return back(next, `google=${err instanceof GoogleAuthError && err.code === 'provider' && /permission/.test(err.message) ? 'missing_scope' : 'failed'}`);
      }
    }
    if (p === '/api/integrations/google/disconnect' && m === 'POST') {
      if (req.headers.get('origin') !== url.origin || req.headers.get('x-requested-with') !== 'XMLHttpRequest') {
        return Response.json({ error: 'This change must originate from the console.' }, { status: 403 });
      }
      await deleteConnection(env.DB);
      await writeLog(env.DB, { level: 'warn', source: 'admin', event: 'admin.google_disconnected', message: `Google account disconnected by ${email}`, detail: { by: email } });
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'Not found.' }, { status: 404 });
  }
  // Per-admin capability: super_admins and edit-admins may mutate; read-only
  // admins may only view. Capability is global to the admin (applies to all
  // their assigned newsletters).
  const canEdit = isSuper || auth.capability === 'edit';
  // Creating/deleting newsletters additionally requires the global toggle, and
  // only edit-capable admins qualify (a read-only admin never mutates). An API
  // token is governed by its grants alone: account-level edit.
  const allowNlCrud = principal ? principal.account === 'edit' : isSuper || (canEdit && env.ALLOW_ADMIN_NEWSLETTER_CRUD === 'true');
  const canSeeNl = (id: string): boolean => principal ? levelFor(principal, id) !== null : isSuper || auth.newsletterIds.includes(id);
  const canEditNl = (id: string): boolean => principal ? levelFor(principal, id) === 'edit' : canEdit;

  // -------- current user's UI preferences --------

  // Persist the signed-in admin's theme. Creates the admin row on first write
  // (seeded with the supplied theme) and updates it thereafter. The email is
  // taken from the Access header, so a user can only change their own setting.
  if (p === '/api/preferences' && m === 'PUT') {
    const { theme } = await req.json<{ theme?: string }>();
    if (theme !== 'light' && theme !== 'dark') {
      return Response.json({ error: 'theme must be "light" or "dark"' }, { status: 400 });
    }
    await env.DB
      .prepare(
        "INSERT INTO admins (email, theme) VALUES (?, ?) " +
          "ON CONFLICT(email) DO UPDATE SET theme = excluded.theme, updated_at = datetime('now')",
      )
      .bind(email, theme)
      .run();
    return Response.json({ ok: true, theme });
  }

  // -------- global runtime settings --------

  if (p === '/api/branding/logo' && (m === 'PUT' || m === 'DELETE')) {
    if (!isSuper) return forbidden();
    if (m === 'DELETE') {
      await rawEnv.ASSETS_R2.delete(BRANDING_LOGO_KEY);
      return Response.json({ ok: true });
    }
    const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
    const declaredType = req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!declaredType || !allowedTypes.has(declaredType)) {
      return Response.json({ error: 'Use a PNG, JPEG, or WebP image.' }, { status: 400 });
    }
    if (Number(req.headers.get('content-length')) > MAX_BRANDING_LOGO_BYTES) {
      return Response.json({ error: 'Logo must be 256 KB or smaller.' }, { status: 413 });
    }
    if (!req.body) return Response.json({ error: 'Image is required.' }, { status: 400 });
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BRANDING_LOGO_BYTES) {
        await reader.cancel();
        return Response.json({ error: 'Logo must be 256 KB or smaller.' }, { status: 413 });
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const isPng = size >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b);
    const isJpeg = size >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    const isWebp = size >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    if (!((declaredType === 'image/png' && isPng) || (declaredType === 'image/jpeg' && isJpeg) || (declaredType === 'image/webp' && isWebp))) {
      return Response.json({ error: 'Image content does not match its PNG, JPEG, or WebP type.' }, { status: 400 });
    }
    await rawEnv.ASSETS_R2.put(BRANDING_LOGO_KEY, bytes, { httpMetadata: { contentType: declaredType } });
    return Response.json({ ok: true, logo_url: await brandingLogoUrl(rawEnv.ASSETS_R2) });
  }

  // Returns every configurable key with its effective value and provenance so
  // the Settings page can show what is overridden vs. falling back to the
  // built-in default. Resolution is two-level: D1 `settings` row -> default.
  if (p === '/api/settings' && m === 'GET') {
    if (!isSuper) return forbidden();
    const stored = await readStoredSettings(rawEnv.DB);
    const items = SETTING_KEYS.map((key) => {
      const dbVal = stored.get(key) ?? null;
      const def = SETTINGS_DEFAULTS[key];
      return {
        key,
        value: dbVal ?? def,
        stored: dbVal,
        fallback: def,
        source: dbVal != null ? 'db' : 'default',
      };
    });
    return Response.json({ settings: items });
  }

  // Upserts (or, when a value is null, clears) settings. Clearing a key makes
  // it fall back to the built-in default again.
  if (p === '/api/settings' && m === 'PUT') {
    if (!isSuper) return forbidden();
    const body = await req.json<{ updates?: Record<string, string | null> }>();
    const updates = body.updates ?? {};
    if ('TURNSTILE_ENABLED' in updates || 'TURNSTILE_SITE_KEY' in updates) {
      return Response.json({ error: 'Use Settings > Subscribe to validate and configure Turnstile before enabling it, or to confirm widget deletion.' }, { status: 400 });
    }
    const errors: Record<string, string> = {};
    const toSet: Array<[string, string]> = [];
    const toDelete: string[] = [];
    for (const [key, val] of Object.entries(updates)) {
      if (!isSettingKey(key)) {
        errors[key] = 'unknown setting';
        continue;
      }
      if (INSTALLER_LOCKED_SETTINGS.has(key)) {
        errors[key] = 'recorded by the installer and cannot be changed here';
        continue;
      }
      if (val === null) {
        toDelete.push(key);
        continue;
      }
      const err = validateSetting(key, val);
      if (err) {
        errors[key] = err;
        continue;
      }
      toSet.push([key, val]);
    }
    if (Object.keys(errors).length > 0) {
      return Response.json({ error: 'validation failed', errors }, { status: 400 });
    }

    const stmts: D1PreparedStatement[] = [];
    for (const [key, val] of toSet) {
      // The global default footer HTML is sanitized to the allow-list before it
      // is stored, so the consumer can trust it without re-sanitizing.
      const stored = key === 'DEFAULT_FOOTER_HTML' ? sanitizeFooterHtml(val) : val;
      stmts.push(
        rawEnv.DB.prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?) " +
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
        ).bind(key, stored),
      );
    }
    for (const key of toDelete) {
      stmts.push(rawEnv.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key));
    }
    if (stmts.length > 0) await rawEnv.DB.batch(stmts);
    if ('CAMPAIGN_APPROVAL_REQUIRED' in updates) {
      const to = updates.CAMPAIGN_APPROVAL_REQUIRED === 'true';
      await writeLog(env.DB, {
        level: to ? 'info' : 'warn', source: 'admin', event: 'admin.approval_global_changed',
        message: `Approval ${to ? 'required for all newsletters' : 'no longer required for all newsletters'} by ${email}`,
        detail: { by: email, from: approvalRequiredGlobally(env), to },
      });
    }

    return Response.json({ ok: true, changed: toSet.length, cleared: toDelete.length });
  }

  // Resolves the installer-recorded Cloudflare account ID to its display name
  // for the Settings page (Deployment details). Uses the read-only token.
  // Returns `{ id, name }`; on failure `name` is null with a non-fatal `error`
  // so the UI can fall back to showing the ID.
  if (p === '/api/account' && m === 'GET') {
    if (!isSuper) return forbidden();
    const id = env.ACCESS_ACCOUNT_ID ?? '';
    if (!id) return Response.json({ id, name: null, error: 'account ID not recorded by the installer' });
    if (!env.CF_READ_API_TOKEN) {
      return Response.json({ id, name: null, error: 'read API token (CF_READ_API_TOKEN) not configured' });
    }
    try {
      const res = await fetch(`${CF_API}/accounts/${id}`, {
        headers: { authorization: `Bearer ${env.CF_READ_API_TOKEN}` },
      });
      const body: any = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false || !body?.result?.name) {
        const msg =
          (body?.errors ?? []).map((e: { message?: string }) => e.message).filter(Boolean).join('; ') ||
          `HTTP ${res.status}`;
        return Response.json({ id, name: null, error: `could not read account: ${msg}` });
      }
      return Response.json({ id, name: String(body.result.name) });
    } catch (e) {
      return Response.json({ id, name: null, error: `could not read account: ${(e as Error).message}` });
    }
  }

  // Lists the account's Zero Trust "Emails" lists so the Settings page can show
  // the configured list by name and offer a pick-list when it is changed. Uses
  // the Zero Trust token that already syncs list membership. Returns
  // `{ items }` always; on failure includes a non-fatal `error`.
  if (p === '/api/access-lists' && m === 'GET') {
    if (!isSuper) return forbidden();
    if (!env.CF_ZT_API_TOKEN) {
      return Response.json({ items: [], error: 'Zero Trust API token (CF_ZT_API_TOKEN) not configured' });
    }
    if (!env.ACCESS_ACCOUNT_ID) {
      return Response.json({ items: [], error: 'account ID not recorded by the installer' });
    }
    try {
      const body = await cfZtJson(env, `${CF_API}/accounts/${env.ACCESS_ACCOUNT_ID}/gateway/lists?type=EMAIL`);
      const items = ((body.result ?? []) as Array<{ id?: string; name?: string }>)
        .filter((l) => l?.id)
        .map((l) => ({ id: String(l.id), name: String(l.name ?? l.id) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return Response.json({ items });
    } catch (e) {
      return Response.json({ items: [], error: `could not list Emails lists: ${(e as Error).message}` });
    }
  }

  // -------- console users (super admins) --------
  //
  // Super-admin-only API backing the Settings → "Super admins" tab. Regular
  // admins are now managed per-newsletter (/api/newsletters/:id/admins) and
  // carry a read-only/edit capability instead of a global manage-users toggle.
  // Adding/removing a user also syncs the Cloudflare Access list (best-effort,
  // surfaced as `list_warning`).
  const adminMatch = /^\/api\/admins(?:\/(.+))?$/.exec(p);
  if (adminMatch) {
    // The top-level users API now manages super_admins only and is super-only.
    // Regular admins are managed per-newsletter (/api/newsletters/:id/admins).
    if (!isSuper) return forbidden();
    const target = adminMatch[1] ? decodeURIComponent(adminMatch[1]) : '';

    // Reconcile the Access list with the admins table (super_admin only).
    if (target === 'reconcile' && m === 'POST') {
      if (!isSuper) return forbidden();
      if (!listSyncReady(env)) {
        return Response.json(
          { error: 'Access list not configured (set CF_ZT_API_TOKEN + ACCESS_ACCOUNT_ID + ACCESS_LIST_ID).' },
          { status: 400 },
        );
      }
      try {
        const { added, removed } = await reconcileAccessList(env);
        return Response.json({ ok: true, added, removed });
      } catch (e) {
        return Response.json({ error: `reconcile failed: ${(e as Error).message}` }, { status: 502 });
      }
    }

    // ---- list users ----
    if (!target && m === 'GET') {
      const rows = await env.DB
        .prepare(
          'SELECT a.email, a.role, a.theme, a.created_at, an.newsletter_id, n.name AS newsletter_name ' +
            'FROM admins a ' +
            'LEFT JOIN admins_newsletters an ON an.email = a.email ' +
            'LEFT JOIN newsletters n ON n.id = an.newsletter_id ' +
            'ORDER BY a.email',
        )
        .all<{
          email: string;
          role: Role;
          theme: string;
          created_at: string;
          newsletter_id: string | null;
          newsletter_name: string | null;
        }>();
      const byEmail = new Map<
        string,
        { email: string; role: Role; theme: string; created_at: string; newsletters: Array<{ id: string; name: string }> }
      >();
      for (const r of rows.results ?? []) {
        let u = byEmail.get(r.email);
        if (!u) {
          u = { email: r.email, role: r.role, theme: r.theme, created_at: r.created_at, newsletters: [] };
          byEmail.set(r.email, u);
        }
        if (r.newsletter_id) u.newsletters.push({ id: r.newsletter_id, name: r.newsletter_name ?? r.newsletter_id });
      }
      let items = [...byEmail.values()];
      // An admin-manager only sees users that share one of their newsletters
      // (plus themselves); super_admins see everyone.
      if (!isSuper) {
        const mine = new Set(auth.newsletterIds);
        items = items.filter((u) => u.email === auth.email || u.newsletters.some((nl) => mine.has(nl.id)));
      }
      return Response.json({ items });
    }

    // ---- create user ----
    if (!target && m === 'POST') {
      const body = await req.json<{ email?: string; role?: string; newsletter_ids?: string[] }>();
      const newEmail = (body.email ?? '').trim().toLowerCase();
      const role = (body.role ?? 'admin') as Role;
      const nlIds = Array.from(new Set((body.newsletter_ids ?? []).map((s) => String(s))));
      if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        return Response.json({ error: 'valid email required' }, { status: 400 });
      }
      if (role !== 'admin' && role !== 'super_admin') {
        return Response.json({ error: "role must be 'admin' or 'super_admin'" }, { status: 400 });
      }
      // Non-super managers cannot mint super_admins and are confined to their
      // own newsletters.
      if (!isSuper) {
        if (role === 'super_admin') return forbidden();
        const mine = new Set(auth.newsletterIds);
        if (!nlIds.every((id) => mine.has(id))) return forbidden();
      }
      if (role === 'admin' && nlIds.length === 0) {
        return Response.json({ error: 'an admin must be assigned at least one newsletter' }, { status: 400 });
      }
      if (nlIds.length) {
        const found = await env.DB
          .prepare(`SELECT id FROM newsletters WHERE id IN (${inPlaceholders(nlIds.length)})`)
          .bind(...nlIds)
          .all<{ id: string }>();
        if ((found.results ?? []).length !== nlIds.length) {
          return Response.json({ error: 'one or more newsletters do not exist' }, { status: 400 });
        }
      }
      const exists = await env.DB.prepare('SELECT 1 AS x FROM admins WHERE email = ?').bind(newEmail).first();
      if (exists) return Response.json({ error: 'user already exists' }, { status: 409 });

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare('INSERT INTO admins (email, role) VALUES (?, ?)').bind(newEmail, role),
      ];
      if (role === 'admin') {
        for (const id of nlIds) {
          stmts.push(
            env.DB
              .prepare('INSERT OR IGNORE INTO admins_newsletters (email, newsletter_id) VALUES (?, ?)')
              .bind(newEmail, id),
          );
        }
      }
      await env.DB.batch(stmts);
      const list_warning = await addEmailToAccessList(env, newEmail);
      const notify_warning = await notifyUser(env, newEmail, role, 'added');
      return Response.json({ ok: true, email: newEmail, role, list_warning, notify_warning }, { status: 201 });
    }

    // ---- operations on a specific user ----
    if (target && (m === 'PATCH' || m === 'DELETE')) {
      const tEmail = target.toLowerCase();
      const existing = await env.DB
        .prepare('SELECT email, role FROM admins WHERE email = ?')
        .bind(tEmail)
        .first<{ email: string; role: Role }>();
      if (!existing) return Response.json({ error: 'not found' }, { status: 404 });

      // Non-super managers can never touch a super_admin, and can only act on
      // users confined to their own newsletters.
      if (!isSuper) {
        if (existing.role === 'super_admin') return forbidden();
        const { results } = await env.DB
          .prepare('SELECT newsletter_id FROM admins_newsletters WHERE email = ?')
          .bind(tEmail)
          .all<{ newsletter_id: string }>();
        const mine = new Set(auth.newsletterIds);
        if (!(results ?? []).every((r) => mine.has(r.newsletter_id))) return forbidden();
      }

      if (m === 'DELETE') {
        if (tEmail === auth.email) {
          return Response.json({ error: 'you cannot delete your own account' }, { status: 400 });
        }
        if (existing.role === 'super_admin') {
          const cnt = await env.DB
            .prepare("SELECT COUNT(*) AS n FROM admins WHERE role = 'super_admin'")
            .first<{ n: number }>();
          if ((cnt?.n ?? 0) <= 1) {
            return Response.json({ error: 'cannot delete the only super_admin' }, { status: 409 });
          }
        }
        const orphaned = await newslettersWithSoleAdmin(env.DB, tEmail);
        if (orphaned.length) {
          return Response.json(
            { error: 'user is the only admin of one or more newsletters; assign another admin first', newsletters: orphaned },
            { status: 409 },
          );
        }
        await env.DB.batch([
          env.DB.prepare('DELETE FROM admins_newsletters WHERE email = ?').bind(tEmail),
          env.DB.prepare('DELETE FROM admins WHERE email = ?').bind(tEmail),
        ]);
        const list_warning = await removeEmailFromAccessList(env, tEmail);
        const notify_warning = await notifyUser(env, tEmail, existing.role, 'removed');
        return Response.json({ ok: true, list_warning, notify_warning });
      }

      // PATCH: update role and/or newsletter assignments.
      const body = await req.json<{ role?: string; newsletter_ids?: string[] }>();
      const nextRole = (body.role ?? existing.role) as Role;
      if (nextRole !== 'admin' && nextRole !== 'super_admin') {
        return Response.json({ error: "role must be 'admin' or 'super_admin'" }, { status: 400 });
      }
      if (!isSuper && nextRole === 'super_admin') return forbidden();

      const hasNlUpdate = Array.isArray(body.newsletter_ids);
      const nlIds = hasNlUpdate ? Array.from(new Set(body.newsletter_ids!.map((s) => String(s)))) : null;
      if (!isSuper && nlIds) {
        const mine = new Set(auth.newsletterIds);
        if (!nlIds.every((id) => mine.has(id))) return forbidden();
      }
      if (nextRole === 'admin' && hasNlUpdate && nlIds!.length === 0) {
        return Response.json({ error: 'an admin must be assigned at least one newsletter' }, { status: 400 });
      }
      if (nlIds && nlIds.length) {
        const found = await env.DB
          .prepare(`SELECT id FROM newsletters WHERE id IN (${inPlaceholders(nlIds.length)})`)
          .bind(...nlIds)
          .all<{ id: string }>();
        if ((found.results ?? []).length !== nlIds.length) {
          return Response.json({ error: 'one or more newsletters do not exist' }, { status: 400 });
        }
      }
      // Replacing assignments (or promoting to super_admin, which drops them)
      // must not strand a newsletter without an admin.
      if (hasNlUpdate || nextRole === 'super_admin') {
        const keep = new Set<string>(nextRole === 'super_admin' ? [] : nlIds ?? []);
        const stranded = await newslettersWithSoleAdmin(env.DB, tEmail, keep);
        if (stranded.length) {
          return Response.json(
            { error: 'change would leave a newsletter with no admin; assign another admin first', newsletters: stranded },
            { status: 409 },
          );
        }
      }

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare("UPDATE admins SET role = ?, updated_at = datetime('now') WHERE email = ?").bind(nextRole, tEmail),
      ];
      if (nextRole === 'super_admin') {
        // super_admins see everything; drop their explicit assignments.
        stmts.push(env.DB.prepare('DELETE FROM admins_newsletters WHERE email = ?').bind(tEmail));
      } else if (hasNlUpdate) {
        stmts.push(env.DB.prepare('DELETE FROM admins_newsletters WHERE email = ?').bind(tEmail));
        for (const id of nlIds!) {
          stmts.push(
            env.DB
              .prepare('INSERT OR IGNORE INTO admins_newsletters (email, newsletter_id) VALUES (?, ?)')
              .bind(tEmail, id),
          );
        }
      }
      await env.DB.batch(stmts);
      return Response.json({ ok: true, email: tEmail, role: nextRole });
    }
  }

  // -------- newsletters --------

  if (m === 'GET' && p === '/api/newsletters') {
    const limit = clamp(Number(url.searchParams.get('limit') ?? '20'), 1, 1000);
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('cursor') ?? '0') || 0));
    const search = url.searchParams.get('q')?.trim() ?? '';
    const searchPattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const sortColumns: Record<string, string> = {
      name: 'n.name COLLATE NOCASE',
      inbound_address: 'n.inbound_address COLLATE NOCASE',
      subscriber_count: 'subscriber_count',
      author_count: 'author_count',
      enabled: 'n.enabled',
    };
    const sortColumn = sortColumns[url.searchParams.get('sort') ?? ''] ?? sortColumns.name;
    const sortDirection = url.searchParams.get('direction') === 'desc' ? 'DESC' : 'ASC';
    // Admins only see the newsletters they are assigned to; super admins see all.
    if (!seesAll && auth.newsletterIds.length === 0) {
      return Response.json({ items: [], total: 0, enabledTotal: 0, filteredTotal: 0, nextCursor: null });
    }
    const scope = seesAll ? '' : `WHERE n.id IN (${inPlaceholders(auth.newsletterIds.length)})`;
    const scopeBinds = seesAll ? [] : auth.newsletterIds;
    const searchFilter = search
      ? "(n.name COLLATE NOCASE LIKE ? ESCAPE '\\' OR n.inbound_address COLLATE NOCASE LIKE ? ESCAPE '\\')"
      : '';
    const where = `${scope}${searchFilter ? `${scope ? ' AND' : 'WHERE'} ${searchFilter}` : ''}`;
    const searchBinds = search ? [searchPattern, searchPattern] : [];
    const [page, counts, filteredCount] = await Promise.all([
      env.DB
        .prepare(
          `SELECT n.id, n.name, n.inbound_address, n.from_address, n.from_name, n.slug, n.allow_public_signup, n.require_approval, n.is_internal, n.enabled, n.created_at, ` +
            `(SELECT COUNT(*) FROM subscribers s WHERE s.newsletter_id = n.id AND (n.is_internal = 0 OR s.source = 'directory')) AS subscriber_count, ` +
            `(SELECT COUNT(*) FROM subscribers s WHERE s.newsletter_id = n.id AND (n.is_internal = 0 OR s.source = 'directory') AND s.status='active') AS active_count, ` +
            `(SELECT COUNT(*) FROM authors a WHERE a.newsletter_id = n.id) AS author_count ` +
            `FROM newsletters n ${where} ORDER BY ${sortColumn} ${sortDirection}, n.id ASC LIMIT ? OFFSET ?`,
        )
        .bind(...scopeBinds, ...searchBinds, limit, offset)
        .all(),
      env.DB
        .prepare(
          `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN n.enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled_total ` +
            `FROM newsletters n ${scope}`,
        )
        .bind(...scopeBinds)
        .first<{ total: number; enabled_total: number }>(),
      search
        ? env.DB
            .prepare(`SELECT COUNT(*) AS n FROM newsletters n ${where}`)
            .bind(...scopeBinds, ...searchBinds)
            .first<{ n: number }>()
        : Promise.resolve(null),
    ]);
    const items = page.results ?? [];
    const total = counts?.total ?? 0;
    const filteredTotal = filteredCount?.n ?? total;
    return Response.json({
      items,
      total,
      enabledTotal: counts?.enabled_total ?? 0,
      filteredTotal,
      nextCursor: offset + items.length < filteredTotal ? offset + limit : null,
    });
  }

  if (m === 'POST' && p === '/api/newsletters') {
    // Creating newsletters is a super_admin action unless the global toggle
    // ALLOW_ADMIN_NEWSLETTER_CRUD lets admins do it too.
    if (!allowNlCrud) return forbidden();
    const { name, inbound_address, from_address, from_name, reply_to_address, reply_to_author, footer_html, footer_text } = await req.json<{
      name?: string;
      inbound_address?: string;
      from_address?: string;
      from_name?: string | null;
      reply_to_address?: unknown;
      reply_to_author?: unknown;
      footer_html?: string | null;
      footer_text?: string | null;
    }>();
    const nm = (name ?? '').trim();
    const addr = (inbound_address ?? '').trim().toLowerCase();
    if (!nm) return Response.json({ error: 'Please add a name.' }, { status: 400 });
    if (nm.length < 3) return Response.json({ error: 'Invalid name, too short. Min lenght is 3 characters.' }, { status: 400 });
    if (!addr || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
      return Response.json({ error: 'valid inbound_address required' }, { status: 400 });
    }
    // Names must be unique, case-insensitively.
    const dupe = await env.DB
      .prepare('SELECT 1 FROM newsletters WHERE name = ? COLLATE NOCASE LIMIT 1')
      .bind(nm)
      .first();
    if (dupe) return Response.json({ error: 'a newsletter with this name already exists' }, { status: 409 });
    let from: string | null = null;
    if (typeof from_address === 'string' && from_address.trim() !== '') {
      const r = validateFromAddress(from_address, env.BASE_DOMAIN);
      if ('error' in r) return Response.json({ error: r.error }, { status: 400 });
      from = r.value;
    }
    const fromName = normalizeFromName(from_name);
    if ('error' in fromName) return Response.json({ error: fromName.error }, { status: 400 });
    const replyTo = normalizeReplyToAddress(reply_to_address);
    if ('error' in replyTo) return Response.json({ error: replyTo.error }, { status: 400 });
    if (reply_to_author !== undefined && typeof reply_to_author !== 'boolean') {
      return Response.json({ error: 'reply_to_author must be a boolean' }, { status: 400 });
    }
    const fh = normalizeFooterHtml(footer_html);
    if ('error' in fh) return Response.json({ error: fh.error }, { status: 400 });
    const ft = normalizeFooterText(footer_text);
    if ('error' in ft) return Response.json({ error: ft.error }, { status: 400 });
    const id = crypto.randomUUID();
    // Auto-derive a unique public slug from the name (editable later). Public
    // signup itself stays off (allow_public_signup defaults to 0).
    const [slug, routingLookup] = await Promise.all([uniqueSlug(env, nm), lookupRoutingRule(env, addr)]);
    const statements = [
      env.DB
        .prepare(
          'INSERT INTO newsletters (id, name, inbound_address, from_address, from_name, reply_to_address, reply_to_author, footer_html, footer_text, slug, enabled) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
        )
        .bind(id, nm, addr, from, fromName.value, replyTo.value, reply_to_author === true ? 1 : 0, fh.value, ft.value, slug),
    ];
    // Keep the ">= 1 admin per newsletter" invariant: an admin who creates a
    // newsletter (via the toggle) is auto-assigned to it. Super admins assign
    // admins explicitly via the user-management API. TODO(step 4): require at
    // least one admin assignment when a super_admin creates a newsletter.
    if (!isSuper && !principal) {
      statements.push(
        env.DB.prepare('INSERT OR IGNORE INTO admins_newsletters (email, newsletter_id) VALUES (?, ?)').bind(auth.email, id),
      );
    }
    try {
      await env.DB.batch(statements);
    } catch (err) {
      const msg = (err as Error).message;
      if (/UNIQUE/i.test(msg)) {
        return /name/i.test(msg)
          ? Response.json({ error: 'a newsletter with this name already exists' }, { status: 409 })
          : Response.json({ error: 'inbound address already in use' }, { status: 409 });
      }
      throw err;
    }
    const routing_warning = await createRoutingRule(env, addr, routingLookup);
    return Response.json({
      id,
      name: nm,
      inbound_address: addr,
      from_address: from,
      from_name: fromName.value,
      reply_to_address: replyTo.value,
      reply_to_author: reply_to_author === true ? 1 : 0,
      enabled: 1,
      routing_warning,
    }, { status: 201 });
  }

  const nl = /^\/api\/newsletters\/([^/]+)(\/.*)?$/.exec(p);
  if (nl) {
    const nid = decodeURIComponent(nl[1]!);
    const rest = nl[2] ?? '';

    // Admins may only touch newsletters they are assigned to. 404 (not 403) so
    // an admin cannot probe which newsletter ids exist. Super admins pass.
    if (!canSeeNl(nid)) return Response.json({ error: 'not found' }, { status: 404 });

    // Capability gate: any non-GET request under a newsletter is a mutation
    // (settings, subscribers, authors, admin assignments). Read-only admins may
    // view but not change anything; super_admins and edit-admins pass. This is
    // the single choke point — individual sub-routes below assume edit access.
    if (m !== 'GET' && !canEditNl(nid)) return forbidden();

    // An internal newsletter's subscribers are maintained by the mailing-list sync: they can be
    // viewed and exported, never edited, imported or added by hand.
    const internalNl = rest.startsWith('/subscribers')
      ? (await env.DB.prepare('SELECT is_internal FROM newsletters WHERE id = ?').bind(nid).first<{ is_internal: number }>())?.is_internal === 1
      : false;
    if (internalNl && m !== 'GET') {
      return Response.json({ error: 'The subscribers of an internal newsletter come from its mailing lists and cannot be edited.' }, { status: 409 });
    }

    // Newsletter admins are managed by people in the console, never by API tokens.
    if (principal && (rest === '/admins' || rest.startsWith('/admins/'))) return Response.json({ error: 'not found' }, { status: 404 });

    // ---- admins assigned to this newsletter ----
    // Manage regular admins where they belong: on the newsletter. Listing is
    // open to anyone who can see the newsletter; mutations already required
    // edit (or super) via the gate above.
    if (rest === '/admins' && m === 'GET') {
      const { results } = await env.DB
        .prepare(
          "SELECT a.email, a.capability FROM admins a " +
            "JOIN admins_newsletters an ON an.email = a.email " +
            "WHERE an.newsletter_id = ? AND a.role = 'admin' ORDER BY a.email",
        )
        .bind(nid)
        .all<{ email: string; capability: Capability }>();
      return Response.json({ items: results ?? [] });
    }
    if (rest === '/admins' && m === 'POST') {
      const body = await req.json<{ email?: string; capability?: string }>();
      const newEmail = (body.email ?? '').trim().toLowerCase();
      const capability: Capability = body.capability === 'edit' ? 'edit' : 'read_only';
      if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        return Response.json({ error: 'valid email required' }, { status: 400 });
      }
      const existing = await env.DB
        .prepare('SELECT role FROM admins WHERE email = ?')
        .bind(newEmail)
        .first<{ role: Role }>();
      if (existing?.role === 'super_admin') {
        return Response.json(
          { error: 'that user is a super admin and already has full access' },
          { status: 409 },
        );
      }
      // Already assigned to this newsletter?
      const already = await env.DB
        .prepare('SELECT 1 AS x FROM admins_newsletters WHERE email = ? AND newsletter_id = ?')
        .bind(newEmail, nid)
        .first();
      if (already) return Response.json({ error: 'already an admin of this newsletter' }, { status: 409 });

      let list_warning: string | undefined;
      let notify_warning: string | undefined;
      if (!existing) {
        // Brand-new console user: create the admin row with the chosen
        // capability, then sync the Access list + notify.
        await env.DB
          .prepare('INSERT INTO admins (email, role, capability) VALUES (?, ?, ?)')
          .bind(newEmail, 'admin', capability)
          .run();
        list_warning = await addEmailToAccessList(env, newEmail);
      }
      // Existing admins keep their current capability (use the row toggle to
      // change it); only the assignment is added here.
      await env.DB
        .prepare('INSERT OR IGNORE INTO admins_newsletters (email, newsletter_id) VALUES (?, ?)')
        .bind(newEmail, nid)
        .run();
      // Notify a brand-new console user once the assignment exists, so the
      // email can name the newsletter.
      if (!existing) notify_warning = await notifyUser(env, newEmail, 'admin', 'added');
      return Response.json({ ok: true, email: newEmail, list_warning, notify_warning }, { status: 201 });
    }
    const nlAdminMatch = /^\/admins\/(.+)$/.exec(rest);
    if (nlAdminMatch) {
      const tEmail = decodeURIComponent(nlAdminMatch[1]!).toLowerCase();
      // The target must be an admin assigned to this newsletter.
      const target = await env.DB
        .prepare('SELECT role FROM admins WHERE email = ?')
        .bind(tEmail)
        .first<{ role: Role }>();
      if (!target || target.role !== 'admin') {
        return Response.json({ error: 'not found' }, { status: 404 });
      }
      const assigned = await env.DB
        .prepare('SELECT 1 AS x FROM admins_newsletters WHERE email = ? AND newsletter_id = ?')
        .bind(tEmail, nid)
        .first();
      if (!assigned) return Response.json({ error: 'not found' }, { status: 404 });

      if (m === 'PATCH') {
        const body = await req.json<{ capability?: string }>();
        if (body.capability !== 'edit' && body.capability !== 'read_only') {
          return Response.json({ error: "capability must be 'edit' or 'read_only'" }, { status: 400 });
        }
        await env.DB
          .prepare("UPDATE admins SET capability = ?, updated_at = datetime('now') WHERE email = ?")
          .bind(body.capability, tEmail)
          .run();
        return Response.json({ ok: true });
      }
      if (m === 'DELETE') {
        // Remove this assignment. If it was the admin's last newsletter, remove
        // the user entirely (sync the Access list + notify). The newsletter is
        // never stranded: super_admins always manage every newsletter.
        await env.DB
          .prepare('DELETE FROM admins_newsletters WHERE email = ? AND newsletter_id = ?')
          .bind(tEmail, nid)
          .run();
        const remaining = await env.DB
          .prepare('SELECT COUNT(*) AS n FROM admins_newsletters WHERE email = ?')
          .bind(tEmail)
          .first<{ n: number }>();
        let list_warning: string | undefined;
        let notify_warning: string | undefined;
        if ((remaining?.n ?? 0) === 0) {
          await env.DB.prepare('DELETE FROM admins WHERE email = ?').bind(tEmail).run();
          list_warning = await removeEmailFromAccessList(env, tEmail);
          notify_warning = await notifyUser(env, tEmail, 'admin', 'removed');
        }
        return Response.json({ ok: true, removed_user: (remaining?.n ?? 0) === 0, list_warning, notify_warning });
      }
    }

    // ---- newsletter root: detail / update / delete ----
    if (rest === '') {
      if (m === 'GET') {
        const row = await env.DB
          .prepare(
            `SELECT n.id, n.name, n.inbound_address, n.from_address, n.from_name, n.reply_to_address, n.reply_to_author, n.footer_html, n.footer_text, n.footer_incoming, ` +
              `n.mail_merge_enabled, n.mail_merge_incoming, n.mail_merge_html, n.mail_merge_text, n.slug, n.allow_public_signup, n.tracking_enabled, n.require_approval, n.is_internal, n.directory_synced_at, n.enabled, n.created_at, ` +
              `(SELECT COUNT(*) FROM subscribers s WHERE s.newsletter_id = n.id AND (n.is_internal = 0 OR s.source = 'directory')) AS subscriber_count, ` +
              `(SELECT COUNT(*) FROM subscribers s WHERE s.newsletter_id = n.id AND (n.is_internal = 0 OR s.source = 'directory') AND s.status='active') AS active_count, ` +
              `(SELECT COUNT(*) FROM authors a WHERE a.newsletter_id = n.id) AS author_count, ` +
              `(SELECT COUNT(*) FROM campaigns c WHERE c.newsletter_id = n.id) AS campaign_count ` +
              `FROM newsletters n WHERE n.id = ?`,
          )
          .bind(nid)
          .first();
        if (!row) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json(row);
      }
      if (m === 'PATCH') {
        const body = await req.json<{
          name?: string;
          enabled?: boolean;
          inbound_address?: string;
          from_address?: string | null;
          from_name?: string | null;
          reply_to_address?: unknown;
          reply_to_author?: unknown;
          footer_html?: string | null;
          footer_text?: string | null;
          mail_merge_enabled?: unknown;
          mail_merge_incoming?: unknown;
          mail_merge_html?: unknown;
          mail_merge_text?: unknown;
          slug?: string;
          allow_public_signup?: boolean;
          require_approval?: unknown;
          tracking_enabled?: unknown;
          footer_incoming?: unknown;
          is_internal?: unknown;
        }>();
        const sets: string[] = [];
        const binds: unknown[] = [];
        if (typeof body.name === 'string') {
          const nm = body.name.trim();
          if (!nm) return Response.json({ error: 'Please add a name.' }, { status: 400 });
          if (nm.length < 3) {
            return Response.json({ error: 'Invalid name, too short. Min lenght is 3 characters.' }, { status: 400 });
          }
          // Reject a rename that collides with another newsletter's name
          // (case-insensitive); the newsletter itself is excluded.
          const dupe = await env.DB
            .prepare('SELECT 1 FROM newsletters WHERE name = ? COLLATE NOCASE AND id <> ? LIMIT 1')
            .bind(nm, nid)
            .first();
          if (dupe) return Response.json({ error: 'a newsletter with this name already exists' }, { status: 409 });
          sets.push('name = ?');
          binds.push(nm);
        }
        if (typeof body.enabled === 'boolean') {
          sets.push('enabled = ?');
          binds.push(body.enabled ? 1 : 0);
        }
        // from_address: a non-empty string sets the per-newsletter sender;
        // null or an empty string clears it (falls back to newsletter@<BASE_DOMAIN>).
        if (body.from_address === null || body.from_address === '') {
          sets.push('from_address = ?');
          binds.push(null);
        } else if (typeof body.from_address === 'string') {
          const r = validateFromAddress(body.from_address, env.BASE_DOMAIN);
          if ('error' in r) return Response.json({ error: r.error }, { status: 400 });
          sets.push('from_address = ?');
          binds.push(r.value);
        }
        if ('from_name' in body) {
          const fromName = normalizeFromName(body.from_name);
          if ('error' in fromName) return Response.json({ error: fromName.error }, { status: 400 });
          sets.push('from_name = ?');
          binds.push(fromName.value);
        }
        if ('reply_to_address' in body) {
          const replyTo = normalizeReplyToAddress(body.reply_to_address);
          if ('error' in replyTo) return Response.json({ error: replyTo.error }, { status: 400 });
          sets.push('reply_to_address = ?');
          binds.push(replyTo.value);
        }
        if ('reply_to_author' in body) {
          if (typeof body.reply_to_author !== 'boolean') {
            return Response.json({ error: 'reply_to_author must be a boolean' }, { status: 400 });
          }
          sets.push('reply_to_author = ?');
          binds.push(body.reply_to_author ? 1 : 0);
        }
        if (typeof body.inbound_address === 'string') {
          const addr = body.inbound_address.trim().toLowerCase();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
            return Response.json({ error: 'valid inbound_address required' }, { status: 400 });
          }
          sets.push('inbound_address = ?');
          binds.push(addr);
        }
        // footer_html / footer_text: null or empty string clears the override
        // (inherits the global default); a string is length-checked, and the
        // HTML is sanitized to the allow-list before storing.
        if ('footer_html' in body) {
          const fh = normalizeFooterHtml(body.footer_html);
          if ('error' in fh) return Response.json({ error: fh.error }, { status: 400 });
          sets.push('footer_html = ?');
          binds.push(fh.value);
        }
        if ('footer_text' in body) {
          const ft = normalizeFooterText(body.footer_text);
          if ('error' in ft) return Response.json({ error: ft.error }, { status: 400 });
          sets.push('footer_text = ?');
          binds.push(ft.value);
        }
        if ('mail_merge_enabled' in body) {
          if (typeof body.mail_merge_enabled !== 'boolean') {
            return Response.json({ error: 'mail_merge_enabled must be a boolean' }, { status: 400 });
          }
          sets.push('mail_merge_enabled = ?');
          binds.push(body.mail_merge_enabled ? 1 : 0);
        }
        if ('mail_merge_incoming' in body) {
          if (typeof body.mail_merge_incoming !== 'boolean') {
            return Response.json({ error: 'mail_merge_incoming must be a boolean' }, { status: 400 });
          }
          sets.push('mail_merge_incoming = ?');
          binds.push(body.mail_merge_incoming ? 1 : 0);
        }
        for (const field of ['mail_merge_html', 'mail_merge_text'] as const) {
          if (!(field in body)) continue;
          const value = body[field];
          const max = field === 'mail_merge_html' ? MAIL_MERGE_HTML_MAX : MAIL_MERGE_TEXT_MAX;
          if (value !== null && typeof value !== 'string') {
            return Response.json({ error: `${field} must be a string or null` }, { status: 400 });
          }
          if (value && value.length > max) {
            return Response.json({ error: `${field} too long (max ${max} chars)` }, { status: 400 });
          }
          sets.push(`${field} = ?`);
          binds.push(value?.trim() ? field === 'mail_merge_html' ? sanitizeMailMergeHtml(value) : value : null);
        }
        // slug: the public subscribe identifier. An empty value re-derives a
        // unique slug from the (possibly just-renamed) name; a provided value is
        // format-validated and checked for uniqueness.
        if (typeof body.slug === 'string') {
          const raw = body.slug.trim().toLowerCase();
          let slug: string;
          if (raw === '') {
            // Prefer the name being set in this same request; otherwise fall
            // back to the newsletter's existing name from D1 so the slug is
            // always derived from a human-readable name, not the UUID.
            let baseName = typeof body.name === 'string' ? body.name.trim() : '';
            if (!baseName) {
              const existing = await env.DB
                .prepare('SELECT name FROM newsletters WHERE id = ? LIMIT 1')
                .bind(nid)
                .first<{ name: string }>();
              baseName = existing?.name ?? '';
            }
            slug = await uniqueSlug(env, baseName || nid, nid);
          } else {
            if (!SLUG_RE.test(raw) || raw.length > SLUG_MAX) {
              return Response.json(
                { error: 'slug must be lowercase letters, numbers and single hyphens' },
                { status: 400 },
              );
            }
            const clash = await env.DB
              .prepare('SELECT 1 FROM newsletters WHERE slug = ? AND id <> ? LIMIT 1')
              .bind(raw, nid)
              .first();
            if (clash) return Response.json({ error: 'that slug is already in use' }, { status: 409 });
            slug = raw;
          }
          sets.push('slug = ?');
          binds.push(slug);
        }
        if ('footer_incoming' in body) {
          if (typeof body.footer_incoming !== 'boolean') {
            return Response.json({ error: 'footer_incoming must be a boolean' }, { status: 400 });
          }
          sets.push('footer_incoming = ?');
          binds.push(body.footer_incoming ? 1 : 0);
        }
        let becameInternal = false;
        // Irreversible: only from the console, never through an API token.
        if (principal && 'is_internal' in body) return forbidden();
        if ('is_internal' in body || body.allow_public_signup === true) {
          const cur = await env.DB.prepare('SELECT is_internal, allow_public_signup FROM newsletters WHERE id = ?').bind(nid).first<{ is_internal: number; allow_public_signup: number }>();
          if (!cur) return Response.json({ error: 'not found' }, { status: 404 });
          if (body.allow_public_signup === true && (cur.is_internal === 1 || body.is_internal === true)) {
            return Response.json({ error: 'An internal newsletter has no public signup.' }, { status: 409 });
          }
          if ('is_internal' in body) {
            if (typeof body.is_internal !== 'boolean') return Response.json({ error: 'is_internal must be a boolean' }, { status: 400 });
            if (!body.is_internal && cur.is_internal === 1) {
              return Response.json({ error: 'An internal newsletter cannot be turned back into an external one.' }, { status: 409 });
            }
            if (body.is_internal && cur.is_internal !== 1) {
              const campaigns = await env.DB.prepare('SELECT COUNT(*) AS n FROM campaigns WHERE newsletter_id = ?').bind(nid).first<{ n: number }>();
              if (campaigns?.n) return Response.json({ error: 'A newsletter that has already sent campaigns cannot be made internal.' }, { status: 409 });
              if (cur.allow_public_signup === 1 && body.allow_public_signup !== false) {
                return Response.json({ error: 'Turn off public signup before making the newsletter internal.' }, { status: 409 });
              }
              sets.push('is_internal = ?', 'allow_public_signup = ?');
              binds.push(1, 0);
              // Internal recipients have implicit consent, so tracking starts on (when allowed globally); it can still be turned off.
              if (!('tracking_enabled' in body) && trackingEnabledGlobally(env)) {
                sets.push('tracking_enabled = ?');
                binds.push(1);
              }
              becameInternal = true;
            }
          }
        }
        if (typeof body.allow_public_signup === 'boolean' && !becameInternal) {
          sets.push('allow_public_signup = ?');
          binds.push(body.allow_public_signup ? 1 : 0);
        }
        if ('tracking_enabled' in body) {
          if (typeof body.tracking_enabled !== 'boolean') {
            return Response.json({ error: 'tracking_enabled must be a boolean' }, { status: 400 });
          }
          if (body.tracking_enabled && !trackingEnabledGlobally(env)) {
            return Response.json({ error: 'Tracking is disabled in Settings; enable it there first.' }, { status: 409 });
          }
          sets.push('tracking_enabled = ?');
          binds.push(body.tracking_enabled ? 1 : 0);
        }
        // Every attempt to change the approval requirement is audited with the actor.
        let approvalAudit: { from: boolean; to: boolean } | null = null;
        if ('require_approval' in body) {
          const refuse = async (status: number, error: string, reason: string) => {
            await writeLog(env.DB, {
              level: 'warn', source: 'admin', event: 'admin.approval_setting_refused', newsletterId: nid,
              message: `Refused: ${email} tried to ${body.require_approval ? 'require' : 'stop requiring'} approval (${reason})`,
              detail: { by: email, requested: body.require_approval, reason },
            });
            return Response.json({ error }, { status });
          };
          if (typeof body.require_approval !== 'boolean') {
            return refuse(400, 'require_approval must be a boolean', 'invalid value');
          }
          if (!body.require_approval && approvalRequiredGlobally(env)) {
            return refuse(409, 'Approval is required for all newsletters by a super admin.', 'required globally');
          }
          if (body.require_approval) {
            const authors = await env.DB.prepare('SELECT COUNT(*) AS n FROM authors WHERE newsletter_id = ?').bind(nid).first<{ n: number }>();
            if (!authors?.n) return refuse(409, 'Add at least one author before requiring approval.', 'no authors');
          }
          const before = await env.DB.prepare('SELECT require_approval FROM newsletters WHERE id = ?').bind(nid).first<{ require_approval: number }>();
          approvalAudit = { from: before?.require_approval === 1, to: body.require_approval };
          sets.push('require_approval = ?');
          binds.push(body.require_approval ? 1 : 0);
        }
        if (sets.length === 0) return Response.json({ error: 'no fields' }, { status: 400 });
        const touchesEmail = EMAIL_SETTING_FIELDS.some((field) => field in body);
        // Capture the current address + enabled state before the update so we
        // can reconcile the Email Routing rule (move on rename, enable/disable
        // on toggle) afterwards.
        const touchesRouting =
          typeof body.inbound_address === 'string' || typeof body.enabled === 'boolean';
        let cur: { inbound_address: string; enabled: number } | null = null;
        if (touchesRouting) {
          cur = await env.DB
            .prepare('SELECT inbound_address, enabled FROM newsletters WHERE id = ?')
            .bind(nid)
            .first<{ inbound_address: string; enabled: number }>();
        }
        binds.push(nid);
        try {
          const res = await env.DB
            .prepare(`UPDATE newsletters SET ${sets.join(', ')} WHERE id = ? AND NOT ${NEWSLETTER_BEING_INGESTED_SQL}${touchesEmail ? ` AND NOT ${NEWSLETTER_BEING_SENT_SQL}` : ''}`)
            .bind(...binds, nid, ...(touchesEmail ? [nid] : []))
            .run();
          if (!res.meta?.changes) {
            const exists = await env.DB.prepare('SELECT 1 AS x FROM newsletters WHERE id = ?').bind(nid).first();
            if (!exists) return Response.json({ error: 'not found' }, { status: 404 });
            const ingesting = await env.DB.prepare(`SELECT ${NEWSLETTER_BEING_INGESTED_SQL} AS yes`).bind(nid).first<{ yes: number }>();
            if (ingesting?.yes) {
              return Response.json(
                { error: INGESTION_CONFLICT.message, code: INGESTION_CONFLICT.code },
                { status: 409, headers: { 'retry-after': String(INGESTION_CONFLICT.retryAfterSeconds) } },
              );
            }
            return Response.json({ error: SENDING_CONFLICT.message, code: SENDING_CONFLICT.code }, { status: 409 });
          }
          if (becameInternal) {
            await writeLog(env.DB, {
              level: 'warn', source: 'admin', event: 'admin.newsletter_made_internal', newsletterId: nid,
              message: `Newsletter made internal by ${email}; this cannot be undone`,
              detail: { by: email },
            });
          }
          if (approvalAudit) {
            await writeLog(env.DB, {
              level: approvalAudit.to ? 'info' : 'warn', source: 'admin', event: 'admin.approval_setting_changed', newsletterId: nid,
              message: `Approval ${approvalAudit.to ? 'required' : 'no longer required'} for this newsletter by ${email}` + (approvalAudit.from === approvalAudit.to ? ' (unchanged)' : ''),
              detail: { by: email, from: approvalAudit.from, to: approvalAudit.to },
            });
          }
        } catch (err) {
          if (/UNIQUE/i.test((err as Error).message)) {
            return Response.json({ error: 'inbound address already in use' }, { status: 409 });
          }
          throw err;
        }
        let routing_warning: string | undefined;
        if (cur) {
          const newAddr =
            typeof body.inbound_address === 'string'
              ? body.inbound_address.trim().toLowerCase()
              : cur.inbound_address;
          const newEnabled =
            typeof body.enabled === 'boolean' ? body.enabled : cur.enabled === 1;
          if (newAddr !== cur.inbound_address) {
            // Rename: move the rule (preserving the resulting enabled state).
            routing_warning = await moveRoutingRule(env, cur.inbound_address, newAddr, newEnabled);
          } else if (newEnabled !== (cur.enabled === 1)) {
            // Enable/disable toggle: flip the rule's enabled flag to match.
            routing_warning = await setRoutingRuleEnabled(env, newAddr, newEnabled);
          }
        }
        return Response.json({ ok: true, routing_warning });
      }
      if (m === 'DELETE') {
        // Deleting newsletters is a super_admin action unless the toggle lets
        // admins do it too (membership already checked above).
        if (!allowNlCrud) return forbidden();
        const cur = await env.DB
          .prepare('SELECT inbound_address FROM newsletters WHERE id = ?')
          .bind(nid)
          .first<{ inbound_address: string }>();
        if (!cur) return Response.json({ error: 'not found' }, { status: 404 });
        const hasCampaigns = await env.DB
          .prepare('SELECT COUNT(*) AS n FROM campaigns WHERE newsletter_id = ?')
          .bind(nid)
          .first<{ n: number }>();
        if ((hasCampaigns?.n ?? 0) > 0) return Response.json({ error: 'Cannot delete, the newsletter has campaigns' }, { status: 409 });
        // A big list is removed in slices so no single statement or invocation runs into the
        // Workers/D1 limits. A retry continues where a partial run stopped.
        for (let slice = 0; ; slice++) {
          if (slice >= MAX_DELETE_SLICES) {
            return Response.json({ error: 'This newsletter has too many subscribers to delete in one request. Run the delete again to continue.' }, { status: 409, headers: { 'retry-after': '5' } });
          }
          const res = await env.DB
            .prepare('DELETE FROM subscribers WHERE id IN (SELECT id FROM subscribers WHERE newsletter_id = ? LIMIT ?)')
            .bind(nid, DELETE_SLICE_ROWS)
            .run();
          if ((res.meta?.changes ?? 0) < DELETE_SLICE_ROWS) break;
        }
        const results = await env.DB.batch([
          env.DB
            .prepare(
              'DELETE FROM logs WHERE newsletter_id = ? AND EXISTS (SELECT 1 FROM newsletters WHERE id = ?) ' +
                'AND NOT EXISTS (SELECT 1 FROM campaigns WHERE newsletter_id = ?)',
            )
            .bind(nid, nid, nid),
          env.DB
            .prepare(
              'DELETE FROM newsletters WHERE id = ? AND NOT EXISTS (SELECT 1 FROM campaigns WHERE newsletter_id = ?)',
            )
            .bind(nid, nid),
          env.DB
            .prepare('DELETE FROM api_client_grants WHERE newsletter_id = ? AND NOT EXISTS (SELECT 1 FROM newsletters WHERE id = ?)')
            .bind(nid, nid),
        ]);
        if (!results[1]?.meta?.changes) {
          const camp = await env.DB
            .prepare('SELECT COUNT(*) AS n FROM campaigns WHERE newsletter_id = ?')
            .bind(nid)
            .first<{ n: number }>();
          if ((camp?.n ?? 0) > 0) {
            return Response.json({ error: 'Cannot delete, the newsletter has campaigns' }, { status: 409 });
          }
          return Response.json({ error: 'not found' }, { status: 404 });
        }
        const routing_warning = await deleteRoutingRule(env, cur.inbound_address);
        return Response.json({ ok: true, routing_warning });
      }
    }

    // ---- authors (scoped to newsletter) ----
    if (rest === '/authors') {
      if (m === 'GET') {
        const { results } = await env.DB
          .prepare('SELECT email, name, created_at FROM authors WHERE newsletter_id = ? ORDER BY created_at DESC')
          .bind(nid)
          .all<{ email: string; name: string | null; created_at: string }>();
        return Response.json({ items: results ?? [] });
      }
      if (m === 'POST') {
        const { email, name } = await req.json<{ email: string; name?: string | null }>();
        const norm = (email ?? '').trim().toLowerCase();
        if (!norm || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) {
          return Response.json({ error: 'valid email required' }, { status: 400 });
        }
        try {
          await env.DB
            .prepare('INSERT INTO authors (newsletter_id, email, name) VALUES (?, ?, ?)')
            .bind(nid, norm, name ?? null)
            .run();
        } catch (err) {
          if (/UNIQUE|PRIMARY KEY/i.test((err as Error).message)) {
            return Response.json({ error: 'author already exists' }, { status: 409 });
          }
          throw err;
        }
        return Response.json({ email: norm, name: name ?? null }, { status: 201 });
      }
    }
    const am = /^\/authors\/(.+)$/.exec(rest);
    if (am) {
      const email = decodeURIComponent(am[1]!).toLowerCase();
      if (m === 'DELETE') {
        const res = await env.DB
          .prepare('DELETE FROM authors WHERE newsletter_id = ? AND email = ?')
          .bind(nid, email)
          .run();
        if (!res.meta?.changes) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json({ ok: true });
      }
      if (m === 'PATCH') {
        const body = await req.json<{ name?: string | null }>();
        const res = await env.DB
          .prepare('UPDATE authors SET name = ? WHERE newsletter_id = ? AND email = ?')
          .bind(body.name ?? null, nid, email)
          .run();
        if (!res.meta?.changes) return Response.json({ error: 'not found' }, { status: 404 });
        return Response.json({ ok: true });
      }
    }

    // ---- authors export / import ----
    if (rest === '/authors/export' && m === 'GET') {
      const { results } = await env.DB
        .prepare('SELECT email, name, created_at FROM authors WHERE newsletter_id = ? ORDER BY email ASC')
        .bind(nid)
        .all<{ email: string; name: string | null; created_at: string }>();
      const stamp = new Date().toISOString().slice(0, 10);
      const csvEscape = (v: string | null) => {
        const s = v ?? '';
        return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const rows = (results ?? []).map((r) => `${csvEscape(r.email)},${csvEscape(r.name)},${csvEscape(r.created_at)}`);
      const csv = ['email,name,created_at', ...rows].join('\r\n') + '\r\n';
      return new Response(csv, {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="authors-${stamp}.csv"`,
        },
      });
    }
    if (rest === '/authors/import' && m === 'POST') {
      if (!canEditNl(nid)) return forbidden();
      const ct = req.headers.get('content-type') ?? '';
      const text = ct.includes('application/json')
        ? (await req.json<{ csv: string }>()).csv
        : await req.text();
      // CSV columns: email (col 0), name (col 1, optional). Header row is skipped.
      // Duplicates (by email, case-insensitive) are skipped, not updated.
      const existing = await env.DB
        .prepare('SELECT email FROM authors WHERE newsletter_id = ?')
        .bind(nid)
        .all<{ email: string }>();
      const seen = new Set((existing.results ?? []).map((r) => r.email.toLowerCase()));
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length - 1 > IMPORT_MAX_ROWS) {
        return Response.json({ error: `The file has ${lines.length - 1} rows; the limit is ${IMPORT_MAX_ROWS} per import. Split the file and import it in parts.` }, { status: 413 });
      }
      let added = 0;
      let duplicated = 0;
      let pending: D1PreparedStatement[] = [];
      const flush = async () => {
        if (pending.length) await env.DB.batch(pending);
        pending = [];
      };
      for (const line of lines.slice(1)) {
        const cols = splitCsvLine(line);
        const email = (cols[0] ?? '').trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
        if (seen.has(email)) { duplicated++; continue; }
        seen.add(email);
        const name = (cols[1] ?? '').trim() || null;
        pending.push(env.DB
          .prepare('INSERT INTO authors (newsletter_id, email, name) VALUES (?, ?, ?) ON CONFLICT(newsletter_id, email) DO NOTHING')
          .bind(nid, email, name));
        added++;
        if (pending.length >= IMPORT_BATCH) await flush();
      }
      await flush();
      return Response.json({ ok: true, added, duplicated });
    }

    // ---- mailing lists of an internal newsletter ----
    if (rest === '/directory' || rest.startsWith('/directory/')) {
      const row = await env.DB.prepare('SELECT is_internal, directory_synced_at FROM newsletters WHERE id = ?').bind(nid).first<{ is_internal: number; directory_synced_at: string | null }>();
      if (!row) return Response.json({ error: 'not found' }, { status: 404 });
      if (row.is_internal !== 1) return Response.json({ error: 'This is not an internal newsletter.' }, { status: 409 });
      if (rest === '/directory' && m === 'GET') {
        const members = await env.DB
          .prepare("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = ? AND source = 'directory' AND status = 'active'")
          .bind(nid)
          .first<{ n: number }>();
        return Response.json({
          provider: 'google',
          configured: directoryConfigured(env),
          auth: directoryAuth(env),
          connection: await getConnectionInfo(env.DB),
          lists: await listDirectoryLists(env.DB, nid),
          synced_at: row.directory_synced_at,
          active_members: members?.n ?? 0,
        });
      }
      if (rest === '/directory/lists' && m === 'POST') {
        const body = await req.json<{ address?: unknown }>().catch(() => ({} as { address?: unknown }));
        const address = typeof body.address === 'string' ? normalizeListAddress(body.address) : null;
        if (!address) return Response.json({ error: 'A valid mailing list address is required.' }, { status: 400 });
        const count = (await env.DB.prepare('SELECT COUNT(*) AS n FROM newsletter_directory_lists WHERE newsletter_id = ?').bind(nid).first<{ n: number }>())?.n ?? 0;
        if (count >= DIRECTORY_MAX_LISTS) return Response.json({ error: `At most ${DIRECTORY_MAX_LISTS} mailing lists are allowed.` }, { status: 409 });
        await env.DB.prepare('INSERT INTO newsletter_directory_lists (newsletter_id, address) VALUES (?, ?) ON CONFLICT(newsletter_id, address) DO NOTHING').bind(nid, address).run();
        await writeLog(env.DB, { source: 'admin', event: 'admin.directory_list_added', newsletterId: nid, message: `Mailing list ${address} added by ${email}`, detail: { by: email, address } });
        return Response.json({ ok: true, address });
      }
      if (rest === '/directory/lists' && m === 'DELETE') {
        const address = normalizeListAddress(url.searchParams.get('address') ?? '');
        if (!address) return Response.json({ error: 'address required' }, { status: 400 });
        await env.DB.prepare('DELETE FROM newsletter_directory_lists WHERE newsletter_id = ? AND address = ?').bind(nid, address).run();
        await writeLog(env.DB, { source: 'admin', event: 'admin.directory_list_removed', newsletterId: nid, message: `Mailing list ${address} removed by ${email}`, detail: { by: email, address } });
        return Response.json({ ok: true });
      }
      // Expand the lists now. `test` only reports; `sync` also updates the subscribers.
      if ((rest === '/directory/test' || rest === '/directory/sync') && m === 'POST') {
        try {
          const lists = await listDirectoryLists(env.DB, nid);
          if (!lists.length) throw new DirectoryError('Add at least one mailing list first.', 'no_lists');
          const { members, perList } = await expandLists(googleProviderFromEnv(env.DB, env), lists);
          if (rest === '/directory/test') {
            return Response.json({ ok: true, members: members.length, per_list: perList, sample: members.slice(0, 10).map((x) => x.email) });
          }
          const synced = await applyDirectoryMembers(env.DB, nid, members);
          await writeLog(env.DB, { source: 'admin', event: 'admin.directory_synced', newsletterId: nid, message: `Mailing lists synced by ${email}: ${synced.members} member(s)`, detail: { by: email, ...synced } });
          return Response.json({ ok: true, ...synced, per_list: perList });
        } catch (err) {
          if (err instanceof DirectoryError) return Response.json({ error: err.message, code: err.code }, { status: err.code === 'provider' ? 502 : 409 });
          throw err;
        }
      }
    }

    // ---- subscribers (scoped to newsletter) ----
    if (rest === '/subscribers') {
      if (m === 'GET') {
        const status = url.searchParams.get('status');
        const verifiedParam = url.searchParams.get('verified');
        const q = url.searchParams.get('q');
        const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
        const limit = clamp(Number(url.searchParams.get('limit') ?? '50'), 1, 200);
        const VALID_SORT_COLS = new Set(['email', 'full_name', 'first_name', 'last_name', 'tracking_consent', 'status', 'verified', 'bounce_count', 'subscribed_at', 'id']);
        const sortColRaw = url.searchParams.get('sort_key') ?? 'email';
        const sortCol = VALID_SORT_COLS.has(sortColRaw) ? sortColRaw : 'email';
        const sortDir = url.searchParams.get('sort_dir') === 'desc' ? 'DESC' : 'ASC';
        const where: string[] = ['newsletter_id = ?', ...(internalNl ? ["source = 'directory'"] : [])];
        const binds: unknown[] = [nid];
        if (status) {
          where.push('status = ?');
          binds.push(status);
        }
        if (verifiedParam === 'true' || verifiedParam === 'false') {
          where.push('verified = ?');
          binds.push(verifiedParam === 'true' ? 1 : 0);
        }
        const bouncesParam = url.searchParams.get('bounces');
        if (bouncesParam === '0') where.push('bounce_count = 0');
        else if (bouncesParam === 'gt0') where.push('bounce_count > 0');
        else if (bouncesParam === 'hard' || bouncesParam === 'soft' || bouncesParam === 'block') {
          where.push('last_bounce_type = ?');
          binds.push(bouncesParam);
        }
        if (q) {
          where.push('(email LIKE ? OR first_name LIKE ? OR last_name LIKE ? OR full_name LIKE ?)');
          const like = `%${q.replace(/[%_]/g, (c) => '\\' + c)}%`;
          binds.push(like, like, like, like);
        }
        const whereSql = `WHERE ${where.join(' AND ')}`;
        const [page, count] = await Promise.all([
          env.DB
            .prepare(
              `SELECT id, email, first_name, last_name, full_name, tracking_consent, tracking_consent_at, verified, status, bounce_count, ` +
                `hard_bounce_count, soft_bounce_count, last_bounce_type, last_bounce_code, last_bounce_at, ` +
                `subscribed_at FROM subscribers ` +
                `${whereSql} ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`,
            )
            .bind(...binds, limit, offset)
            .all(),
          env.DB
            .prepare(`SELECT COUNT(*) AS n FROM subscribers ${whereSql}`)
            .bind(...binds)
            .first<{ n: number }>(),
        ]);
        const items = page.results ?? [];
        const total = count?.n ?? 0;
        return Response.json({
          items,
          total,
          nextCursor: offset + items.length < total ? offset + limit : null,
        });
      }
      if (m === 'POST') {
        const body = await req.json<{ email: string; first_name?: string; last_name?: string | null; tracking_consent?: boolean }>();
        if (!body.email) return Response.json({ error: 'email required' }, { status: 400 });
        const firstName = cleanName(body.first_name);
        if (!firstName) return Response.json({ error: 'first_name required' }, { status: 400 });
        const consent = body.tracking_consent === true ? 1 : 0;
        const token = crypto.randomUUID();
        await env.DB
          .prepare(
            "INSERT INTO subscribers (newsletter_id, email, first_name, last_name, tracking_consent, tracking_consent_at, token) " +
              "VALUES (?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') END, ?) " +
              "ON CONFLICT(newsletter_id, email) DO UPDATE SET status='active', " +
              'first_name=excluded.first_name, last_name=excluded.last_name, ' +
              'tracking_consent=excluded.tracking_consent, tracking_consent_at=excluded.tracking_consent_at',
          )
          .bind(nid, body.email, firstName, cleanName(body.last_name), consent, consent, token)
          .run();
        return Response.json({ ok: true });
      }
    }
    if (rest === '/subscribers/export' && m === 'GET') {
      const status = url.searchParams.get('status');
      const verifiedParam = url.searchParams.get('verified');
      const q = url.searchParams.get('q');
      const where: string[] = ['newsletter_id = ?', ...(internalNl ? ["source = 'directory'"] : [])];
      const binds: unknown[] = [nid];
      if (status) {
        where.push('status = ?');
        binds.push(status);
      }
      if (verifiedParam === 'true' || verifiedParam === 'false') {
        where.push('verified = ?');
        binds.push(verifiedParam === 'true' ? 1 : 0);
      }
      const bouncesParam = url.searchParams.get('bounces');
      if (bouncesParam === '0') where.push('bounce_count = 0');
      else if (bouncesParam === 'gt0') where.push('bounce_count > 0');
      else if (bouncesParam === 'hard' || bouncesParam === 'soft' || bouncesParam === 'block') {
        where.push('last_bounce_type = ?');
        binds.push(bouncesParam);
      }
      if (q) {
        where.push('(email LIKE ? OR first_name LIKE ? OR last_name LIKE ? OR full_name LIKE ?)');
        const like = `%${q.replace(/[%_]/g, (c) => '\\' + c)}%`;
        binds.push(like, like, like, like);
      }
      const nlRow = await env.DB.prepare('SELECT name FROM newsletters WHERE id = ?').bind(nid).first<{ name: string }>();
      const nlName = nlRow?.name ?? '';
      const header = 'Newsletter,Email,First name,Last name,Verified,Status,Bounces,Last bounce type,Last bounce code,Date subscribed,Tracking consent,Tracking consent date';
      type ExportRow = { email: string; first_name: string | null; last_name: string | null; verified: number; status: string; bounce_count: number; last_bounce_type: string | null; last_bounce_code: string | null; subscribed_at: string; tracking_consent: number; tracking_consent_at: string | null };
      // Streamed page by page (keyed on the unique email) so a large list never sits in memory
      // or in one query result, and each page is a single D1 query.
      let after: string | null = null;
      let headerSent = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const encoder = new TextEncoder();
          if (!headerSent) {
            headerSent = true;
            controller.enqueue(encoder.encode(header + '\r\n'));
            return;
          }
          const { results } = await env.DB
            .prepare(
              `SELECT email, first_name, last_name, verified, status, bounce_count, last_bounce_type, last_bounce_code, subscribed_at, tracking_consent, tracking_consent_at FROM subscribers ` +
                `WHERE ${where.join(' AND ')}${after === null ? '' : ' AND email > ?'} ORDER BY email ASC LIMIT ${EXPORT_PAGE_ROWS}`,
            )
            .bind(...binds, ...(after === null ? [] : [after]))
            .all<ExportRow>();
          const rows = results ?? [];
          if (!rows.length) { controller.close(); return; }
          after = rows[rows.length - 1]!.email;
          controller.enqueue(encoder.encode(rows.map((r) =>
            [nlName, r.email, r.first_name ?? '', r.last_name ?? '', r.verified ? 'True' : 'False', r.status, String(r.bounce_count ?? 0),
              r.last_bounce_type ?? '', r.last_bounce_code ?? '', fmtDate(r.subscribed_at), r.tracking_consent ? 'True' : 'False', fmtDate(r.tracking_consent_at)]
              .map(csvCell).join(',') + '\r\n').join('')));
          if (rows.length < EXPORT_PAGE_ROWS) controller.close();
        },
      });
      const stamp = new Date().toISOString().slice(0, 10);
      return new Response(body, {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="subscribers-${stamp}.csv"`,
        },
      });
    }
    if (rest === '/subscribers/import' && m === 'POST') {
      const ct = req.headers.get('content-type') ?? '';
      const text = ct.includes('application/json')
        ? (await req.json<{ csv: string }>()).csv
        : await req.text();
      // Column detection: read the header row to locate each column by name
      // (case-insensitive; "first name" and "first_name" are equivalent). This
      // handles both the full export format (Newsletter, Email, First name, …)
      // and the import template. Falls back to the template's positions
      // (Email, First name, Last name, Verified, Date subscribed, Tracking
      // consent) when a header is not recognised. Rows without a first name
      // are rejected.
      // Duplicates (by email, case-insensitive) are skipped, not updated —
      // both against existing rows and within the file itself.
      const existing = await env.DB
        .prepare('SELECT email FROM subscribers WHERE newsletter_id = ?')
        .bind(nid)
        .all<{ email: string }>();
      const seen = new Set((existing.results ?? []).map((r) => r.email.toLowerCase()));
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trimStart().startsWith('#'));
      const headerCols = splitCsvLine(lines[0] ?? '').map((c) => c.trim().toLowerCase().replace(/_/g, ' '));
      const known = headerCols.includes('email');
      const fi = (name: string, fallback: number) => known ? headerCols.indexOf(name) : fallback;
      const eIdx = known ? headerCols.indexOf('email') : 0;
      const fnIdx = fi('first name', 1);
      const lnIdx = fi('last name', 2);
      const vIdx = fi('verified', 3);
      const dIdx = fi('date subscribed', 4);
      const tcIdx = fi('tracking consent', 5);
      const tdIdx = fi('tracking consent date', -1);
      if (lines.length - 1 > IMPORT_MAX_ROWS) {
        return Response.json({ error: `The file has ${lines.length - 1} rows; the limit is ${IMPORT_MAX_ROWS} per import. Split the file and import it in parts.` }, { status: 413 });
      }
      let added = 0;
      let duplicated = 0;
      let rejected = 0;
      let pending: D1PreparedStatement[] = [];
      const flush = async () => {
        if (pending.length) await env.DB.batch(pending);
        pending = [];
      };
      for (const line of lines.slice(1)) {
        const cols = splitCsvLine(line);
        const email = (cols[eIdx] ?? '').trim();
        if (!email) continue;
        const key = email.toLowerCase();
        if (seen.has(key)) {
          duplicated++;
          continue;
        }
        const firstName = cleanName(cols[fnIdx]);
        if (!firstName) {
          rejected++;
          continue;
        }
        seen.add(key);
        const verified = parseBool(cols[vIdx]) ? 1 : 0;
        const subscribedAt = fmtDate((cols[dIdx] ?? '').trim());
        const consent = parseBool(cols[tcIdx]) ? 1 : 0;
        const consentAt = consent ? fmtDate((cols[tdIdx] ?? '').trim()) : '';
        const token = crypto.randomUUID();
        pending.push(env.DB
          .prepare(
            "INSERT INTO subscribers (newsletter_id, email, first_name, last_name, verified, subscribed_at, tracking_consent, tracking_consent_at, token) " +
              "VALUES (?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')), ?, CASE WHEN ? = 1 THEN COALESCE(NULLIF(?, ''), datetime('now')) END, ?) " +
              "ON CONFLICT(newsletter_id, email) DO NOTHING",
          )
          .bind(nid, email, firstName, cleanName(cols[lnIdx]), verified, subscribedAt, consent, consent, consentAt, token));
        added++;
        if (pending.length >= IMPORT_BATCH) await flush();
      }
      await flush();
      return Response.json({ ok: true, added, duplicated, rejected });
    }
    // Resend confirmation (verify) email to an unverified subscriber.
    const rcm = /^\/subscribers\/(\d+)\/resend-confirmation$/.exec(rest);
    if (rcm && m === 'POST') {
      const sid = Number(rcm[1]);
      const sub = await env.DB
        .prepare('SELECT id, email, full_name, verified FROM subscribers WHERE id = ? AND newsletter_id = ?')
        .bind(sid, nid)
        .first<{ id: number; email: string; full_name: string | null; verified: number }>();
      if (!sub) return Response.json({ error: 'not found' }, { status: 404 });
      if (sub.verified === 1) return Response.json({ error: 'already verified' }, { status: 409 });
      const confirmToken = crypto.randomUUID();
      await env.DB
        .prepare("UPDATE subscribers SET confirm_token = ?, status = 'active' WHERE id = ?")
        .bind(confirmToken, sid)
        .run();
      const nl = await env.DB
        .prepare('SELECT name, from_address, from_name FROM newsletters WHERE id = ?')
        .bind(nid)
        .first<{ name: string; from_address: string | null; from_name: string | null }>();
      if (nl && env.SEND_EMAIL) {
        const base = resolveTrackingBaseUrl(
          (env as unknown as Record<string, string | undefined>).TRACKING_BASE_URL ?? '',
          env.BASE_DOMAIN ?? '',
        );
        if (!base) {
          return Response.json(
            { error: 'Cannot send verification email: the sending domain is not recorded (re-run the installer)' },
            { status: 503 },
          );
        }
        const verifyUrl = `${base}/verify/${sid}?t=${encodeURIComponent(confirmToken)}`;
        const fromHeader = nl.from_address || defaultSender(env.BASE_DOMAIN ?? '');
        const fromAddr = extractAddr(fromHeader);
        const messageId = `${crypto.randomUUID()}@${env.BASE_DOMAIN ?? 'localhost'}`;
        const subject = `Confirm your subscription to ${nl.name}`;
        const safeName = nl.name.replace(/[&<>"']/g, (c: string) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
        const html =
          `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;color:#0f172a">` +
          `<h1 style="font-size:18px">Confirm your subscription</h1>` +
          `<p>Please confirm that you want to receive <strong>${safeName}</strong> at this address.</p>` +
          `<p style="margin:24px 0"><a href="${verifyUrl}" style="background:#0f172a;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;display:inline-block">Confirm subscription</a></p>` +
          `<p style="font-size:13px;color:#64748b">Or paste this link into your browser:<br><a href="${verifyUrl}" style="color:#2563eb">${verifyUrl}</a></p>` +
          `<p style="font-size:12px;color:#94a3b8">If you didn't request this, you can safely ignore this email — no subscription is created until you confirm.</p>` +
          `</div>`;
        const text =
          `Confirm your subscription to ${nl.name}\n\n` +
          `Please confirm you want to receive ${nl.name} at this address by opening:\n${verifyUrl}\n\n` +
          `If you didn't request this, ignore this email — no subscription is created until you confirm.`;
        const raw = buildEmail({ from: senderAddress(fromHeader, nl.from_name), to: { name: sub.full_name, email: sub.email }, subject, messageId, text, html, attachments: [], headers: { 'X-Entity-Ref-ID': messageId } });
        await env.SEND_EMAIL.send(new EmailMessage(fromAddr, sub.email, raw));
      }
      return Response.json({ ok: true });
    }

    const sm = /^\/subscribers\/(\d+)$/.exec(rest);
    if (sm) {
      const id = Number(sm[1]);
      if (m === 'DELETE') {
        await env.DB
          .prepare('DELETE FROM subscribers WHERE id = ? AND newsletter_id = ?')
          .bind(id, nid)
          .run();
        return Response.json({ ok: true });
      }
      if (m === 'PATCH') {
        const body = await req.json<SubscriberPatch>();
        const sets: string[] = [];
        const binds: unknown[] = [];
        if ('first_name' in body) {
          const firstName = cleanName(body.first_name);
          if (!firstName) return Response.json({ error: 'first_name cannot be empty' }, { status: 400 });
          sets.push('first_name = ?');
          binds.push(firstName);
        }
        if ('last_name' in body) {
          sets.push('last_name = ?');
          binds.push(cleanName(body.last_name));
        }
        if ('tracking_consent' in body) {
          if (typeof body.tracking_consent !== 'boolean') {
            return Response.json({ error: 'tracking_consent must be a boolean' }, { status: 400 });
          }
          sets.push('tracking_consent = ?', body.tracking_consent
            ? "tracking_consent_at = CASE WHEN tracking_consent = 1 THEN tracking_consent_at ELSE datetime('now') END"
            : 'tracking_consent_at = NULL');
          binds.push(body.tracking_consent ? 1 : 0);
        }
        if (body.status) {
          if (!['active', 'unsubscribed', 'bounced', 'complained'].includes(body.status)) {
            return Response.json({ error: "status must be 'active', 'unsubscribed', 'bounced' or 'complained'" }, { status: 400 });
          }
          sets.push('status = ?');
          binds.push(body.status);
          if (body.status === 'unsubscribed') { sets.push("unsubscribed_at = datetime('now')"); sets.push('verified = 0'); }
          // Re-activating clears the bounce history so a stale hard/soft count
          // doesn't immediately disable the address again on the next send.
          if (body.status === 'active') {
            sets.push(
              'bounce_count = 0',
              'hard_bounce_count = 0',
              'soft_bounce_count = 0',
              'last_bounce_type = NULL',
              'last_bounce_code = NULL',
              'last_bounce_at = NULL',
            );
          }
        }
        if (sets.length === 0) return Response.json({ error: 'no fields' }, { status: 400 });
        binds.push(id, nid);
        await env.DB
          .prepare(`UPDATE subscribers SET ${sets.join(', ')} WHERE id = ? AND newsletter_id = ?`)
          .bind(...binds)
          .run();
        return Response.json({ ok: true });
      }
    }
  }

  // -------- campaigns awaiting approval --------

  // What the console's approval notice shows: campaigns waiting for the signed-in
  // user's decision. Only users who can approve (super admins and edit-capable
  // admins, for their newsletters) see any.
  if (m === 'GET' && p === '/api/approvals/pending') {
    if (!canEdit || (!isSuper && auth.newsletterIds.length === 0)) return Response.json({ count: 0, items: [] });
    const scope = isSuper ? '' : ` AND c.newsletter_id IN (${inPlaceholders(auth.newsletterIds.length)})`;
    const binds = isSuper ? [] : auth.newsletterIds;
    const [list, count] = await Promise.all([
      env.DB
        .prepare(
          "SELECT c.id, c.subject, c.newsletter_id, n.name AS newsletter_name, c.sent_by, c.approval_requested_at, c.approval_expires_at " +
            `FROM campaigns c LEFT JOIN newsletters n ON n.id = c.newsletter_id WHERE c.approval_state = 'pending'${scope} ORDER BY c.approval_requested_at, c.id LIMIT 5`,
        )
        .bind(...binds)
        .all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM campaigns c WHERE c.approval_state = 'pending'${scope}`).bind(...binds).first<{ n: number }>(),
    ]);
    return Response.json({ count: count?.n ?? 0, items: list.results ?? [] }, { headers: { 'cache-control': 'no-store' } });
  }

  // -------- campaigns --------

  if (m === 'GET' && p === '/api/campaigns') {
    const limit = clamp(Number(url.searchParams.get('limit') ?? '50'), 1, 200);
    const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
    const newsletterId = url.searchParams.get('newsletter_id');
    // Admins are confined to their newsletters: an explicit filter must be in
    // scope, and absent a filter we restrict the result set to their set.
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        return Response.json({ items: [], total: 0, nextCursor: null });
      }
      if (newsletterId && !auth.newsletterIds.includes(newsletterId)) return forbidden();
    }
    const conds: string[] = [];
    const binds: unknown[] = [];
    if (url.searchParams.get('approval') === 'pending') conds.push("c.approval_state = 'pending'");
    if (newsletterId) {
      conds.push('c.newsletter_id = ?');
      binds.push(newsletterId);
    } else if (!isSuper) {
      conds.push(`c.newsletter_id IN (${inPlaceholders(auth.newsletterIds.length)})`);
      binds.push(...auth.newsletterIds);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const [page, count] = await Promise.all([
      env.DB
        .prepare(
          `SELECT c.id, c.newsletter_id, n.name AS newsletter_name, c.subject, ${CAMPAIGN_STATUS_SQL} AS status, c.delivery_state, ` +
            `${CAMPAIGN_RECIPIENTS_SQL} AS total_recipients, c.sent_count, c.failed_count, ` +
            `${CAMPAIGN_STARTED_SQL} AS started_at, ` +
            `c.attachment_count, c.link_mode, c.created_at, ` +
            `c.completed_at, c.approval_state, c.approval_expires_at, ` +
            `(SELECT COUNT(*) FROM sends s WHERE s.campaign_id = c.id AND s.status = 'bounced') AS bounce_count ` +
            `FROM campaigns c LEFT JOIN newsletters n ON n.id = c.newsletter_id ` +
            `${where} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
        )
        .bind(...binds, limit, offset)
        .all(),
      env.DB
        .prepare(`SELECT COUNT(*) AS n FROM campaigns c ${where}`)
        .bind(...binds)
        .first<{ n: number }>(),
    ]);
    const items = page.results ?? [];
    const total = count?.n ?? 0;
    return Response.json({
      items,
      total,
      nextCursor: offset + items.length < total ? offset + limit : null,
    });
  }

  const campMatch = /^\/api\/campaigns\/([^/]+)(?:\/(timeseries|sends|links|preview|approve|reject))?$/.exec(p);
  if (campMatch) {
    const id = campMatch[1];
    const sub = campMatch[2];

    // Confine admins to campaigns belonging to their newsletters. 404 hides
    // existence of out-of-scope campaigns. Super admins skip the check.
    if (!isSuper) {
      const owner = await env.DB
        .prepare('SELECT newsletter_id FROM campaigns WHERE id = ?')
        .bind(id)
        .first<{ newsletter_id: string }>();
      if (!owner || !auth.newsletterIds.includes(owner.newsletter_id)) {
        return Response.json({ error: 'not found' }, { status: 404 });
      }
    }
    // Campaign mutations (e.g. delete) require edit; read-only admins may only
    // view campaign data.
    if (m !== 'GET' && !canEdit) return forbidden();

    if (m === 'GET' && !sub) {
      const campaign = await env.DB
        .prepare(
          `SELECT c.id, c.newsletter_id, n.name AS newsletter_name, c.subject, ${CAMPAIGN_STATUS_SQL} AS status, c.delivery_state, ` +
            `${CAMPAIGN_RECIPIENTS_SQL} AS total_recipients, c.sent_count, c.failed_count, ` +
            `${CAMPAIGN_STARTED_SQL} AS started_at, ` +
            'c.attachment_count, c.attachment_total_bytes, c.link_mode, c.sent_by, c.created_at, ' +
            'c.approval_state, c.approval_requested_at, c.approval_expires_at, c.approval_decided_by, c.approval_decided_at, c.approval_note, c.notify_author, c.released_at, ' +
            // Delivery progress (shared/dispatch.ts): recipients released by the
            // dispatcher so far (sent, failed, bounced or in a batch being sent),
            // and those still waiting for a later day's budget or a retry.
            "(SELECT COUNT(*) FROM sends s WHERE s.campaign_id = c.id AND (s.status <> 'pending' OR s.batch_id IS NOT NULL)) AS released_count, " +
            "(SELECT COUNT(*) FROM sends s WHERE s.campaign_id = c.id AND s.status = 'pending' AND s.batch_id IS NULL) AS paused_count, " +
            // Open/click tracking per sent email: how many were tracked, and how
            // many have a recorded tracking state (sends before 2.6.5 have none).
            "(SELECT COUNT(*) FROM sends s WHERE s.campaign_id = c.id AND s.tracked = 1) AS tracked_count, " +
            "(SELECT COUNT(*) FROM sends s WHERE s.campaign_id = c.id AND s.tracked IS NOT NULL) AS tracking_recorded_count, " +
            // Unique subscribers who opened / clicked (events count every repeat).
            "(SELECT COUNT(DISTINCT e.subscriber_id) FROM events e WHERE e.campaign_id = c.id AND e.type = 'open') AS unique_opens, " +
            "(SELECT COUNT(DISTINCT e.subscriber_id) FROM events e WHERE e.campaign_id = c.id AND e.type = 'click') AS unique_clicks " +
            'FROM campaigns c LEFT JOIN newsletters n ON n.id = c.newsletter_id WHERE c.id = ?',
        )
        .bind(id)
        .first<Record<string, unknown> & { paused_count: number }>();
      if (!campaign) return Response.json({ error: 'not found' }, { status: 404 });
      // When paused recipients are next released: the dispatcher's scheduled run
      // (normally the next UTC midnight), or the end of an account-level pause.
      let nextReleaseAt: string | null = null;
      let dispatchPaused = false;
      if (campaign.paused_count > 0 && ['sending', 'scheduled', 'paused'].includes(String(campaign.status))) {
        const state = await env.DB
          .prepare('SELECT next_tick_at, paused_until FROM dispatch_state WHERE id = 1')
          .first<{ next_tick_at: number | null; paused_until: number | null }>();
        dispatchPaused = (state?.paused_until ?? 0) > Date.now();
        const at = Math.max(state?.next_tick_at ?? 0, dispatchPaused ? state!.paused_until! : 0);
        nextReleaseAt = at > 0 ? new Date(at).toISOString() : null;
      }
      Object.assign(campaign, { next_release_at: nextReleaseAt, dispatch_paused: dispatchPaused });
      const events = await env.DB
        .prepare(
          'SELECT type, COUNT(*) AS n FROM events WHERE campaign_id = ? GROUP BY type',
        )
        .bind(id)
        .all<{ type: string; n: number }>();
      const attachments = await env.DB
        .prepare(
          'SELECT id, filename, content_type, size, disposition FROM attachments WHERE campaign_id = ?',
        )
        .bind(id)
        .all();
      // A campaign awaiting approval shows who would receive it and when it would finish.
      let approval: unknown = null;
      if (campaign.approval_state === 'pending') {
        const recipients = (await env.DB
          .prepare("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = ? AND status = 'active' AND confirm_token IS NULL")
          .bind(campaign.newsletter_id)
          .first<{ n: number }>())?.n ?? 0;
        approval = { recipients, estimate: await estimateForCampaign(env.DB, env, { recipients }) };
      }
      return Response.json({ campaign, events: events.results ?? [], attachments: attachments.results ?? [], approval });
    }

    // The campaign as the approver reviews it. The content is the author's:
    // the console renders it in a sandboxed iframe with a restrictive policy;
    // inline images are embedded here, remote images are never loaded.
    if (m === 'GET' && sub === 'preview') {
      const row = await env.DB.prepare('SELECT html, text FROM campaigns WHERE id = ?').bind(id).first<{ html: string | null; text: string | null }>();
      if (!row) return Response.json({ error: 'not found' }, { status: 404 });
      // Defence in depth on top of the sandbox and policy: no page-level directives
      // that could redirect the frame (meta refresh), re-point links (base) or pull in
      // other documents.
      let html = stripPreviewTags((row.html?.trim() ? row.html : textToHtml(row.text ?? '')).slice(0, 1_000_000));
      const inline = await env.DB
        .prepare("SELECT r2_key, content_id, content_type, size FROM attachments WHERE campaign_id = ? AND disposition = 'inline' AND content_id IS NOT NULL")
        .bind(id)
        .all<{ r2_key: string; content_id: string; content_type: string; size: number }>();
      for (const a of inline.results ?? []) {
        if (!/^image\/(png|jpeg|gif|webp)$/.test(a.content_type) || a.size > 1_048_576 || !html.includes(`cid:${a.content_id}`)) continue;
        const obj = await env.ARCHIVE.get(a.r2_key);
        if (!obj) continue;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        html = html.split(`cid:${a.content_id}`).join(`data:${a.content_type};base64,${btoa(bin)}`);
      }
      // The review reads the campaign as stored, not the preview copy above: the tags
      // removed from the preview are still in the email the subscribers receive.
      const review = reviewContent((row.html ?? '').slice(0, 1_000_000), (row.text ?? '').slice(0, 200_000));
      return Response.json({ html, text: (row.text ?? '').slice(0, 200_000), review });
    }

    // Approving or rejecting a campaign records the decision; the consumer then
    // releases the campaign (shared/approval.ts). Only requests from the console itself.
    if (m === 'POST' && (sub === 'approve' || sub === 'reject')) {
      if (req.headers.get('origin') !== url.origin || req.headers.get('x-requested-with') !== 'XMLHttpRequest') {
        return Response.json({ error: 'Approval requests must originate from this console.' }, { status: 403 });
      }
      const camp = await env.DB
        .prepare('SELECT c.approval_state, c.approval_expires_at, c.newsletter_id, n.enabled FROM campaigns c LEFT JOIN newsletters n ON n.id = c.newsletter_id WHERE c.id = ?')
        .bind(id)
        .first<{ approval_state: string | null; approval_expires_at: string | null; newsletter_id: string; enabled: number | null }>();
      if (!camp) return Response.json({ error: 'not found' }, { status: 404 });
      const wake = async () => { if (env.QUEUE) await requestSweep(env.QUEUE); };
      if (sub === 'approve') {
        if (!env.QUEUE) return Response.json({ error: 'Approvals need the queue binding, which this installation does not have yet. Update the application first.' }, { status: 503 });
        // Approving again re-sends the wake-up (e.g. when a release was lost).
        if (camp.approval_state === 'approved') {
          await wake();
          await writeLog(env.DB, { source: 'admin', event: 'admin.campaign_release_retried', campaignId: id, newsletterId: camp.newsletter_id, message: `Release of an approved campaign retried by ${email}`, detail: { by: email } });
          return Response.json({ ok: true, state: 'approved' });
        }
        if (camp.enabled === 0) {
          await writeLog(env.DB, { level: 'warn', source: 'admin', event: 'admin.approval_refused', campaignId: id, newsletterId: camp.newsletter_id, message: `Approval by ${email} refused: the newsletter is disabled`, detail: { by: email, reason: 'newsletter disabled' } });
          return Response.json({ error: 'The newsletter is disabled. Enable it before approving.' }, { status: 409 });
        }
        const res = await env.DB
          .prepare(
            "UPDATE campaigns SET approval_state = 'approved', approval_decided_by = ?, approval_decided_at = datetime('now') " +
              "WHERE id = ? AND approval_state = 'pending' AND approval_expires_at > datetime('now')",
          )
          .bind(email, id)
          .run();
        if (!res.meta?.changes) {
          await writeLog(env.DB, { level: 'warn', source: 'admin', event: 'admin.approval_refused', campaignId: id, newsletterId: camp.newsletter_id, message: `Approval by ${email} refused: the campaign is ${camp.approval_state ?? 'not awaiting approval'}`, detail: { by: email, state: camp.approval_state } });
          return Response.json({ error: `This campaign can no longer be approved (${camp.approval_state ?? 'no approval required'}).` }, { status: 409 });
        }
        try {
          await wake();
        } catch (err) {
          await env.DB.prepare("UPDATE campaigns SET approval_state = 'pending', approval_decided_by = NULL, approval_decided_at = NULL WHERE id = ? AND approval_state = 'approved'").bind(id).run();
          return Response.json({ error: `Could not start the campaign: ${(err as Error).message}. Try again.` }, { status: 502 });
        }
        await writeLog(env.DB, { source: 'admin', event: 'admin.campaign_approved', campaignId: id, newsletterId: camp.newsletter_id, message: `Campaign approved by ${email}`, detail: { by: email } });
        return Response.json({ ok: true, state: 'approved' });
      }
      const body = await req.json<{ note?: unknown }>().catch(() => ({} as { note?: unknown }));
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
      const res = await env.DB
        .prepare(
          "UPDATE campaigns SET approval_state = 'rejected', status = 'failed', approval_decided_by = ?, approval_decided_at = datetime('now'), approval_note = ? " +
            "WHERE id = ? AND approval_state = 'pending'",
        )
        .bind(email, note || null, id)
        .run();
      if (!res.meta?.changes) {
        await writeLog(env.DB, { level: 'warn', source: 'admin', event: 'admin.approval_refused', campaignId: id, newsletterId: camp.newsletter_id, message: `Rejection by ${email} refused: the campaign is ${camp.approval_state ?? 'not awaiting approval'}`, detail: { by: email, state: camp.approval_state } });
        return Response.json({ error: `This campaign can no longer be rejected (${camp.approval_state ?? 'no approval required'}).` }, { status: 409 });
      }
      await writeLog(env.DB, { source: 'admin', event: 'admin.campaign_rejected', campaignId: id, newsletterId: camp.newsletter_id, message: `Campaign rejected by ${email}`, detail: { by: email, note } });
      await wake().catch(() => {});
      return Response.json({ ok: true, state: 'rejected' });
    }

    if (m === 'GET' && sub === 'timeseries') {
      const bucket = url.searchParams.get('bucket') === 'day' ? 'day' : 'hour';
      const fmt = bucket === 'day' ? '%Y-%m-%d' : '%Y-%m-%d %H:00';
      const { results } = await env.DB
        .prepare(
          `SELECT strftime(?, ts) AS bucket, type, COUNT(*) AS n ` +
            `FROM events WHERE campaign_id = ? GROUP BY bucket, type ORDER BY bucket ASC`,
        )
        .bind(fmt, id)
        .all();
      return Response.json({ items: results ?? [] });
    }

    // Clicked links: each destination URL with its clicks and unique clickers,
    // most clicked first (click events record the destination in url).
    if (m === 'GET' && sub === 'links') {
      const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
      const limit = clamp(Number(url.searchParams.get('limit') ?? '50'), 1, 200);
      const [page, count] = await Promise.all([
        env.DB
          .prepare(
            "SELECT url, COUNT(*) AS clicks, COUNT(DISTINCT subscriber_id) AS subscribers FROM events " +
              "WHERE campaign_id = ? AND type = 'click' AND url IS NOT NULL GROUP BY url " +
              'ORDER BY clicks DESC, subscribers DESC, url LIMIT ? OFFSET ?',
          )
          .bind(id, limit, offset)
          .all<{ url: string; clicks: number; subscribers: number }>(),
        env.DB
          .prepare("SELECT COUNT(DISTINCT url) AS n FROM events WHERE campaign_id = ? AND type = 'click' AND url IS NOT NULL")
          .bind(id)
          .first<{ n: number }>(),
      ]);
      const items = page.results ?? [];
      const total = count?.n ?? 0;
      return Response.json({ items, total, nextCursor: offset + items.length < total ? offset + limit : null });
    }

    if (m === 'GET' && sub === 'sends') {
      const status = url.searchParams.get('status');
      const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
      const limit = clamp(Number(url.searchParams.get('limit') ?? '50'), 1, 200);
      const where: string[] = ['s.campaign_id = ?'];
      const binds: unknown[] = [id];
      if (status) {
        where.push('s.status = ?');
        binds.push(status);
      }
      const whereSql = `WHERE ${where.join(' AND ')}`;
      const [page, count] = await Promise.all([
        env.DB
          .prepare(
            `SELECT s.id, s.subscriber_id, sub.email, s.status, s.sent_at, s.error, s.message_id ` +
              `FROM sends s LEFT JOIN subscribers sub ON sub.id = s.subscriber_id ` +
              `${whereSql} ORDER BY s.id ASC LIMIT ? OFFSET ?`,
          )
          .bind(...binds, limit, offset)
          .all(),
        env.DB
          .prepare(`SELECT COUNT(*) AS n FROM sends s ${whereSql}`)
          .bind(...binds)
          .first<{ n: number }>(),
      ]);
      const items = page.results ?? [];
      const total = count?.n ?? 0;
      return Response.json({
        items,
        total,
        nextCursor: offset + items.length < total ? offset + limit : null,
      });
    }

    if (m === 'DELETE' && !sub) {
      if (!isSuper) return forbidden();
      const camp = await env.DB
        .prepare('SELECT status FROM campaigns WHERE id = ?')
        .bind(id)
        .first<{ status: string }>();
      if (!camp) return Response.json({ error: 'not found' }, { status: 404 });
      if (camp.status === 'sending') {
        return Response.json({ error: 'cannot delete a campaign that is still in progress' }, { status: 409 });
      }
      // Delete R2 objects before cascade removes the attachment rows.
      const atts = await env.DB
        .prepare('SELECT r2_key FROM attachments WHERE campaign_id = ?')
        .bind(id)
        .all<{ r2_key: string }>();
      for (const a of atts.results ?? []) {
        await env.ARCHIVE.delete(a.r2_key).catch(() => {});
      }
      await env.ARCHIVE.delete(`campaigns/${id}/raw.eml`).catch(() => {});
      // attachments/sends/events cascade via ON DELETE CASCADE; logs do not.
      await env.DB.batch([
        env.DB.prepare('DELETE FROM logs WHERE campaign_id = ?').bind(id),
        env.DB.prepare('DELETE FROM campaigns WHERE id = ?').bind(id),
      ]);
      return Response.json({ ok: true });
    }
  }

  // -------- bounces --------

  if (m === 'GET' && p === '/api/bounces') {
    const limit = clamp(Number(url.searchParams.get('limit') ?? '100'), 1, 500);
    const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
    const since = url.searchParams.get('since') ?? "datetime('now','-7 days')";
    // `since` is either a built-in datetime() expression (inlined) or a literal
    // bound value. Build a shared WHERE so the page and count queries match.
    const sinceExpr = since.startsWith('datetime') ? since : '?';
    const sinceBind = since.startsWith('datetime') ? [] : [since];
    // Confine admins to bounces on their own newsletters' campaigns.
    let nlScope = '';
    const nlBind: string[] = [];
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        return Response.json({ items: [], total: 0, nextCursor: null });
      }
      nlScope = ` AND e.campaign_id IN (SELECT id FROM campaigns WHERE newsletter_id IN (${inPlaceholders(auth.newsletterIds.length)}))`;
      nlBind.push(...auth.newsletterIds);
    }
    const whereSql = `WHERE e.type = 'bounce' AND e.ts > ${sinceExpr}${nlScope}`;
    const [page, count] = await Promise.all([
      env.DB
        .prepare(
          `SELECT e.id, e.campaign_id, e.subscriber_id, sub.email, e.url AS status_code, e.ts, c.subject AS campaign_subject ` +
            `FROM events e LEFT JOIN subscribers sub ON sub.id = e.subscriber_id LEFT JOIN campaigns c ON c.id = e.campaign_id ` +
            `${whereSql} ORDER BY e.ts DESC LIMIT ? OFFSET ?`,
        )
        .bind(...sinceBind, ...nlBind, limit, offset)
        .all(),
      env.DB
        .prepare(`SELECT COUNT(*) AS n FROM events e ${whereSql}`)
        .bind(...sinceBind, ...nlBind)
        .first<{ n: number }>(),
    ]);
    const items = page.results ?? [];
    const total = count?.n ?? 0;
    return Response.json({
      items,
      total,
      nextCursor: offset + items.length < total ? offset + limit : null,
    });
  }

  if (m === 'GET' && p === '/api/bounces/export') {
    const EXPORT_CAP = 100000;
    const since = url.searchParams.get('since') ?? "datetime('now','-7 days')";
    const sinceExpr = since.startsWith('datetime') ? since : '?';
    const sinceBind = since.startsWith('datetime') ? [] : [since];
    let nlScope = '';
    const nlBind: string[] = [];
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        return new Response('Time,Email,Status Code,Campaign Subject,Campaign ID\r\n', {
          headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="bounces-${new Date().toISOString().slice(0, 10)}.csv"` },
        });
      }
      nlScope = ` AND e.campaign_id IN (SELECT id FROM campaigns WHERE newsletter_id IN (${inPlaceholders(auth.newsletterIds.length)}))`;
      nlBind.push(...auth.newsletterIds);
    }
    const { results } = await env.DB
      .prepare(
        'SELECT sub.email, e.url AS status_code, e.ts, e.campaign_id, c.subject AS campaign_subject ' +
          'FROM events e LEFT JOIN subscribers sub ON sub.id = e.subscriber_id LEFT JOIN campaigns c ON c.id = e.campaign_id ' +
          `WHERE e.type = 'bounce' AND e.ts > ${sinceExpr}${nlScope} ORDER BY e.ts DESC LIMIT ?`,
      )
      .bind(...sinceBind, ...nlBind, EXPORT_CAP)
      .all<{ email: string | null; status_code: string | null; ts: string; campaign_id: string; campaign_subject: string | null }>();
    const header = 'Time,Email,Status Code,Campaign Subject,Campaign ID';
    const lines = (results ?? []).map((r) =>
      [r.ts ?? '', r.email ?? '', r.status_code ?? '', r.campaign_subject ?? '', r.campaign_id ?? '']
        .map(csvCell)
        .join(','),
    );
    const csv = [header, ...lines].join('\r\n') + '\r\n';
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="bounces-${stamp}.csv"`,
      },
    });
  }

  // -------- logs --------
  //
  // Level hierarchy: debug < info < warn < error. A "minLevel" filter returns
  // the selected level and every level above it.
  const LEVEL_ORDER = ['debug', 'info', 'warn', 'error'];
  //
  // Unified, searchable activity feed merging the pipeline `logs` table
  // (ingest -> queue -> consumer) with recipient engagement `events`
  // (open/click/bounce/unsubscribe/download). Offset-paginated (cursor =
  // offset) and ordered newest-first.

  // Hourly send counts (UTC buckets) for the Logs page analytics chart. The
  // client re-buckets them into its own local days/hours.
  if (m === 'GET' && p === '/api/logs/analytics') {
    const hours = clamp(Number(url.searchParams.get('hours') ?? '168') || 168, 1, 720);
    const conds = ["s.status IN ('sent','bounced')", "datetime(s.sent_at) >= datetime('now', ?)"];
    const binds: unknown[] = [`-${hours} hours`];
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        conds.push('1 = 0');
      } else {
        conds.push(`c.newsletter_id IN (${inPlaceholders(auth.newsletterIds.length)})`);
        binds.push(...auth.newsletterIds);
      }
    }
    const { results } = await env.DB
      .prepare(
        "SELECT strftime('%Y-%m-%dT%H:00:00Z', s.sent_at) AS hour, " +
          "SUM(CASE WHEN s.status = 'sent' THEN 1 ELSE 0 END) AS delivered, " +
          "SUM(CASE WHEN s.status = 'bounced' THEN 1 ELSE 0 END) AS bounced " +
          'FROM sends s JOIN campaigns c ON c.id = s.campaign_id ' +
          `WHERE ${conds.join(' AND ')} GROUP BY hour ORDER BY hour`,
      )
      .bind(...binds)
      .all<{ hour: string; delivered: number; bounced: number }>();
    return Response.json({ hours, items: results ?? [] });
  }

  if (m === 'GET' && p === '/api/logs') {
    const limit = clamp(Number(url.searchParams.get('limit') ?? '50'), 1, 200);
    const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? '0') || 0);
    const q = (url.searchParams.get('q') ?? '').trim();
    const source = (url.searchParams.get('source') ?? '').trim();
    const level = (url.searchParams.get('level') ?? '').trim();

    const inner =
      "SELECT 'log' AS kind, l.id AS id, l.ts AS ts, l.level AS level, l.source AS source, " +
        'l.event AS event, l.campaign_id AS campaign_id, l.newsletter_id AS newsletter_id, ' +
        'NULL AS subscriber_id, NULL AS email, l.message AS message, l.detail AS detail ' +
        'FROM logs l ' +
      'UNION ALL ' +
      "SELECT 'event' AS kind, e.id AS id, e.ts AS ts, " +
        "CASE WHEN e.type IN ('bounce','complaint') THEN 'warn' ELSE 'info' END AS level, " +
        "CASE WHEN e.type IN ('bounce','complaint') THEN 'bounce' ELSE 'tracker' END AS source, " +
        'e.type AS event, e.campaign_id AS campaign_id, sub.newsletter_id AS newsletter_id, ' +
        'e.subscriber_id AS subscriber_id, sub.email AS email, NULL AS message, e.url AS detail ' +
        'FROM events e LEFT JOIN subscribers sub ON sub.id = e.subscriber_id';

    const conds: string[] = [];
    const binds: unknown[] = [];
    if (source) {
      conds.push('f.source = ?');
      binds.push(source);
    }
    if (level) {
      const idx = LEVEL_ORDER.indexOf(level);
      const levels = idx >= 0 ? LEVEL_ORDER.slice(idx) : [level];
      conds.push(`f.level IN (${levels.map(() => '?').join(',')})`);
      binds.push(...levels);
    }
    if (q) {
      const like = `%${q}%`;
      conds.push(
        '(f.event LIKE ? OR f.message LIKE ? OR f.campaign_id LIKE ? OR f.email LIKE ? OR f.detail LIKE ? OR n.name LIKE ? OR c.subject LIKE ?)',
      );
      binds.push(like, like, like, like, like, like, like);
    }
    // Confine admins to activity on their own newsletters (resolved via the
    // log's own newsletter_id or, failing that, the campaign's).
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        conds.push('1 = 0');
      } else {
        conds.push(`COALESCE(f.newsletter_id, c.newsletter_id) IN (${inPlaceholders(auth.newsletterIds.length)})`);
        binds.push(...auth.newsletterIds);
      }
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    // Resolve the newsletter name from the log's own newsletter_id when present
    // (ingest entries), otherwise via the campaign (consumer entries & events).
    const joined =
      `FROM (${inner}) f ` +
      'LEFT JOIN campaigns c ON c.id = f.campaign_id ' +
      'LEFT JOIN newsletters n ON n.id = COALESCE(f.newsletter_id, c.newsletter_id) ' +
      where;
    const sql =
      `SELECT f.*, n.name AS newsletter_name, c.subject AS campaign_subject ${joined} ` +
      'ORDER BY f.ts DESC, f.id DESC LIMIT ? OFFSET ?';
    const [page, count] = await Promise.all([
      env.DB.prepare(sql).bind(...binds, limit, offset).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n ${joined}`).bind(...binds).first<{ n: number }>(),
    ]);
    const items = page.results ?? [];
    const total = count?.n ?? 0;
    return Response.json({
      items,
      total,
      nextCursor: offset + items.length < total ? offset + limit : null,
    });
  }

  // CSV export of the (filtered) activity feed. Reuses the same merged query
  // and filters as /api/logs, but streams every matching row (capped) instead
  // of paginating.
  if (m === 'GET' && p === '/api/logs/export') {
    const q = (url.searchParams.get('q') ?? '').trim();
    const source = (url.searchParams.get('source') ?? '').trim();
    const level = (url.searchParams.get('level') ?? '').trim();
    const EXPORT_CAP = 100000;

    const inner =
      "SELECT 'log' AS kind, l.id AS id, l.ts AS ts, l.level AS level, l.source AS source, " +
        'l.event AS event, l.campaign_id AS campaign_id, l.newsletter_id AS newsletter_id, ' +
        'NULL AS subscriber_id, NULL AS email, l.message AS message, l.detail AS detail ' +
        'FROM logs l ' +
      'UNION ALL ' +
      "SELECT 'event' AS kind, e.id AS id, e.ts AS ts, " +
        "CASE WHEN e.type IN ('bounce','complaint') THEN 'warn' ELSE 'info' END AS level, " +
        "CASE WHEN e.type IN ('bounce','complaint') THEN 'bounce' ELSE 'tracker' END AS source, " +
        'e.type AS event, e.campaign_id AS campaign_id, sub.newsletter_id AS newsletter_id, ' +
        'e.subscriber_id AS subscriber_id, sub.email AS email, NULL AS message, e.url AS detail ' +
        'FROM events e LEFT JOIN subscribers sub ON sub.id = e.subscriber_id';

    const conds: string[] = [];
    const binds: unknown[] = [];
    if (source) {
      conds.push('f.source = ?');
      binds.push(source);
    }
    if (level) {
      const idx = LEVEL_ORDER.indexOf(level);
      const levels = idx >= 0 ? LEVEL_ORDER.slice(idx) : [level];
      conds.push(`f.level IN (${levels.map(() => '?').join(',')})`);
      binds.push(...levels);
    }
    if (q) {
      const like = `%${q}%`;
      conds.push(
        '(f.event LIKE ? OR f.message LIKE ? OR f.campaign_id LIKE ? OR f.email LIKE ? OR f.detail LIKE ? OR n.name LIKE ? OR c.subject LIKE ?)',
      );
      binds.push(like, like, like, like, like, like, like);
    }
    // Confine admins to activity on their own newsletters (same rule as the
    // paginated feed above).
    if (!isSuper) {
      if (auth.newsletterIds.length === 0) {
        conds.push('1 = 0');
      } else {
        conds.push(`COALESCE(f.newsletter_id, c.newsletter_id) IN (${inPlaceholders(auth.newsletterIds.length)})`);
        binds.push(...auth.newsletterIds);
      }
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const sql =
      `SELECT f.*, n.name AS newsletter_name, c.subject AS campaign_subject FROM (${inner}) f ` +
      'LEFT JOIN campaigns c ON c.id = f.campaign_id ' +
      'LEFT JOIN newsletters n ON n.id = COALESCE(f.newsletter_id, c.newsletter_id) ' +
      `${where} ORDER BY f.ts DESC, f.id DESC LIMIT ?`;
    const { results } = await env.DB
      .prepare(sql)
      .bind(...binds, EXPORT_CAP)
      .all<{
        kind: string;
        ts: string;
        level: string;
        source: string;
        event: string;
        newsletter_name: string | null;
        campaign_subject: string | null;
        campaign_id: string | null;
        email: string | null;
        message: string | null;
        detail: string | null;
      }>();
    // Mirror the table columns, with Campaign ID inserted right after the
    // campaign name. Description matches the table: the log message, or for
    // engagement events the recipient email and event detail.
    const header = 'Time,Level,Newsletter,Campaign,Campaign ID,Source,Event,Description';
    const lines = (results ?? []).map((r) => {
      const description =
        r.message ??
        (r.kind === 'event' ? [r.email, r.detail].filter(Boolean).join(' — ') : '');
      return [
        fmtDate(r.ts),
        r.level ?? '',
        r.newsletter_name ?? '',
        r.campaign_subject ?? '',
        r.campaign_id ?? '',
        r.source ?? '',
        r.event ?? '',
        description,
      ]
        .map(csvCell)
        .join(',');
    });
    const csv = [header, ...lines].join('\r\n') + '\r\n';
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="logs-${stamp}.csv"`,
      },
    });
  }

  // -------- Cloudflare Email Sending stats (per-domain) --------

  // Reads the sending domain's real usage from Cloudflare, not the app's own
  // `sends` table: the daily quota via the Email Service REST API and the
  // emails-sent counts via the GraphQL Analytics API (zone-scoped, 31-day
  // retention). Super-admin only. Each source degrades independently — a
  // missing token scope yields an `*_error` field rather than failing the call.
  if (m === 'GET' && p === '/api/email-sending-stats') {
    if (!isSuper) return forbidden();
    return Response.json(await emailSendingStats(env));
  }

  // -------- help document --------

  // Renders a markdown document stored in the R2 media bucket (key
  // `help.md`). Lets operators ship docs without redeploying the worker.
  if (m === 'GET' && p === '/api/help') {
    const obj = await env.ASSETS_R2.get('help.md');
    const content = obj ? await obj.text() : initialHelpDocument;
    return Response.json(
      { content, updated: obj?.uploaded?.toISOString() ?? null },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // -------- stats / dashboard --------

  if (m === 'GET' && p === '/api/stats/overview') {
    // Admins see aggregates for their newsletters only; super admins see all.
    const scoped = !isSuper;
    if (scoped && auth.newsletterIds.length === 0) {
      return Response.json({
        subscribers: [],
        campaigns: { total: 0, sent: 0, sending: 0 },
        events_last_7d: [],
        newsletters: [],
      });
    }
    const ids = auth.newsletterIds;
    const scopeBinds = scoped ? ids : [];
    const inSql = scoped ? `(${inPlaceholders(ids.length)})` : '';

    const subs = await env.DB
      .prepare(
        `SELECT status, COUNT(*) AS n FROM subscribers ` +
          `${scoped ? `WHERE newsletter_id IN ${inSql} ` : ''}GROUP BY status`,
      )
      .bind(...scopeBinds)
      .all<{ status: string; n: number }>();
    const camps = await env.DB
      .prepare(
        "SELECT COUNT(*) AS total, " +
          "SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS sent, " +
          "SUM(CASE WHEN status='sending' THEN 1 ELSE 0 END) AS sending, " +
          // Emails still to send in the viewer's in-progress campaigns (the
          // account-wide equivalent is the super-admin Backlog).
          "COALESCE(SUM(CASE WHEN status IN ('queued','sending') THEN MAX(total_recipients - sent_count - failed_count, 0) ELSE 0 END), 0) AS scheduled " +
          `FROM campaigns ${scoped ? `WHERE newsletter_id IN ${inSql}` : ''}`,
      )
      .bind(...scopeBinds)
      .first();
    const last7 = await env.DB
      .prepare(
        "SELECT type, COUNT(*) AS n FROM events WHERE ts > datetime('now','-7 days')" +
          (scoped ? ` AND campaign_id IN (SELECT id FROM campaigns WHERE newsletter_id IN ${inSql})` : '') +
          ' GROUP BY type',
      )
      .bind(...scopeBinds)
      .all();
    // Per-newsletter breakdown: the system is multi-tenant, so the dashboard
    // shows each newsletter's own subscriber/campaign counts.
    const perNl = await env.DB
      .prepare(
        'SELECT n.id, n.name, n.enabled, ' +
          "COUNT(DISTINCT s.id) AS subscribers, " +
          "COUNT(DISTINCT CASE WHEN s.status = 'active' THEN s.id END) AS active, " +
          'COUNT(DISTINCT c.id) AS campaigns ' +
          'FROM newsletters n ' +
          'LEFT JOIN subscribers s ON s.newsletter_id = n.id ' +
          'LEFT JOIN campaigns c ON c.newsletter_id = n.id ' +
          (scoped ? `WHERE n.id IN ${inSql} ` : '') +
          'GROUP BY n.id, n.name, n.enabled ' +
          'ORDER BY n.name COLLATE NOCASE',
      )
      .bind(...scopeBinds)
      .all<{ id: string; name: string; enabled: number; subscribers: number; active: number; campaigns: number }>();
    return Response.json({
      subscribers: subs.results ?? [],
      campaigns: camps,
      events_last_7d: last7.results ?? [],
      newsletters: perNl.results ?? [],
    });
  }

  return Response.json({ error: 'not found' }, { status: 404 });
}

// -------- Email Routing rule sync --------
//
// Keeps one Email Routing rule per newsletter, matching the newsletter's
// `inbound_address` (literal "to") and forwarding it to the ingest worker.
// All functions are best-effort: they return a human-readable warning string
// on failure (or when unconfigured) instead of throwing, so newsletter CRUD
// always succeeds even if rule management does not.

const CF_API = 'https://api.cloudflare.com/client/v4';

// Reads the sending domain's real Email Sending usage from Cloudflare. Returns
// two independent sections so the UI can show whatever is available:
//   - `quota`     : the account's resolved daily sending limit (REST API).
//   - sent counts : emails sent over the last 30 days for this zone, broken
//                   down by status, plus today's total (GraphQL Analytics API,
//                   31-day retention). The `total` is the sum across statuses.
// Both use the read token (CF_READ_API_TOKEN); they need, respectively, an
// account Email read scope and the Analytics Read scope. Missing scopes surface
// as `quota_error` / `stats_error` rather than throwing.
async function emailSendingStats(env: Env): Promise<{
  configured: boolean;
  domain: string | null;
  zoneId: string | null;
  quota: { unit: string; value: number } | null;
  quota_error?: string;
  windowStart: string | null;
  windowEnd: string | null;
  total: number;
  today: number;
  byStatus: Record<string, number>;
  stats_error?: string;
  warmup: {
    day: number | null;
    started: boolean;
    dayStartedAt: string | null;
    warmupDailyCap: number;
    minDaily: number;
    maxDaily: number;
    totalDays: number;
    dailyCap: number | null;
    dailyCapDate: string | null;
    sentToday: number;
    demand: number;
  };
}> {
  const token = env.CF_READ_API_TOKEN;
  const zoneId = env.EMAIL_ROUTING_ZONE_ID ?? null;
  const accountId = env.ACCESS_ACCOUNT_ID ?? null;
  const domain = env.BASE_DOMAIN ?? null;
  const todayStr = new Date().toISOString().slice(0, 10);
  const out = {
    configured: Boolean(token && zoneId),
    domain,
    zoneId,
    quota: null as { unit: string; value: number } | null,
    windowStart: null as string | null,
    windowEnd: null as string | null,
    total: 0,
    today: 0,
    byStatus: {} as Record<string, number>,
  } as Awaited<ReturnType<typeof emailSendingStats>>;

  // Warmup progression is read from D1 (state + config + counts), independent of
  // the Cloudflare API, so it is always populated even if the token/zone is
  // missing. The displayed daily cap comes from the live API quota above when
  // available; this `warmup.dailyCap` is the value the consumer cached.
  {
    const cfg = readWarmupConfig(env as unknown as Record<string, string | undefined>);
    const wstate: WarmupState = await loadWarmupState(env.DB);
    const now = new Date();
    const dStart = dayStartSql(now);
    const [sentToday, demand] = await Promise.all([
      countSentSince(env.DB, dStart),
      computeDemand(env.DB),
    ]);
    out.warmup = {
      day: wstate.day,
      started: wstate.day !== null,
      dayStartedAt: wstate.dayStartedAt,
      warmupDailyCap: appliedDailyCap(wstate.day, cfg),
      minDaily: cfg.minDaily,
      maxDaily: cfg.maxDaily,
      totalDays: cfg.totalDays,
      dailyCap: wstate.dailyCap,
      dailyCapDate: wstate.dailyCapDate,
      sentToday,
      demand,
    };
  }

  if (!token) {
    out.quota_error = 'read API token (CF_READ_API_TOKEN) not configured';
    out.stats_error = out.quota_error;
    return out;
  }

  // --- Daily quota (account-scoped REST endpoint, cached in D1 per UTC day) ---
  if (!accountId) {
    out.quota_error = 'account id not configured (save the Sending domain in Settings)';
  } else {
    const [cachedVal, cachedDate] = await Promise.all([
      env.DB.prepare("SELECT value FROM settings WHERE key = 'CACHED_QUOTA_VALUE'").first<{ value: string }>(),
      env.DB.prepare("SELECT value FROM settings WHERE key = 'CACHED_QUOTA_DATE'").first<{ value: string }>(),
    ]);
    if (cachedDate?.value === todayStr && cachedVal?.value) {
      try { out.quota = JSON.parse(cachedVal.value); } catch { out.quota = null; }
    } else {
      try {
        const res = await fetch(`${CF_API}/accounts/${accountId}/email/sending/limits`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const body: any = await res.json().catch(() => ({}));
        if (!res.ok || body?.success === false) {
          out.quota_error =
            (body?.errors ?? []).map((e: { message?: string }) => e.message).filter(Boolean).join('; ') ||
            `HTTP ${res.status}`;
        } else {
          const q = body?.result?.quota;
          out.quota = q && typeof q.value === 'number' ? { unit: q.unit, value: q.value } : null;
          if (out.quota) {
            const upsert = (key: string, val: string) =>
              env.DB.prepare(
                "INSERT INTO settings (key, value) VALUES (?, ?) " +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
              ).bind(key, val);
            await env.DB.batch([
              upsert('CACHED_QUOTA_VALUE', JSON.stringify(out.quota)),
              upsert('CACHED_QUOTA_DATE', todayStr),
            ]);
          }
        }
      } catch (e) {
        out.quota_error = (e as Error).message;
      }
    }
  }

  // --- Emails sent (zone-scoped GraphQL Analytics) ---
  if (!zoneId) {
    out.stats_error = 'sending domain / zone not resolved yet (save the Sending domain in Settings)';
    return out;
  }
  const end = new Date();
  const start = new Date(end.getTime() - 30 * 86_400_000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  out.windowStart = fmt(start);
  out.windowEnd = todayStr;
  const query =
    'query($zoneTag:string!,$start:Date!,$end:Date!){viewer{zones(filter:{zoneTag:$zoneTag}){' +
    'emailSendingAdaptiveGroups(filter:{date_geq:$start,date_leq:$end},limit:10000,orderBy:[date_DESC]){' +
    'count dimensions{date status}}}}}';
  try {
    const res = await fetch(`${CF_API}/graphql`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { zoneTag: zoneId, start: fmt(start), end: fmt(end) } }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (body?.errors?.length) {
      out.stats_error = body.errors.map((e: { message?: string }) => e.message).filter(Boolean).join('; ');
      return out;
    }
    const groups = body?.data?.viewer?.zones?.[0]?.emailSendingAdaptiveGroups ?? [];
    for (const g of groups) {
      const c = Number(g.count ?? 0);
      const status = String(g.dimensions?.status ?? 'unknown');
      out.byStatus[status] = (out.byStatus[status] ?? 0) + c;
      out.total += c;
      if (g.dimensions?.date === todayStr) out.today += c;
    }
  } catch (e) {
    out.stats_error = (e as Error).message;
  }
  return out;
}

function routingReady(env: Env): boolean {
  return Boolean(env.CF_API_TOKEN && env.EMAIL_ROUTING_ZONE_ID);
}

function routingRulesPath(env: Env, suffix = ''): string {
  return `${CF_API}/zones/${env.EMAIL_ROUTING_ZONE_ID}/email/routing/rules${suffix}`;
}

async function cfJson(env: Env, urlStr: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(urlStr, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: {
      authorization: `Bearer ${env.CF_API_TOKEN}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body?.success === false) {
    const msg =
      (body?.errors ?? []).map((e: { message?: string }) => e.message).filter(Boolean).join('; ') ||
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

// The installer and updater always deploy the ingest worker under this name.
const INGEST_WORKER_NAME = 'cf-newsletter-ingest';

function ruleBody(addr: string, enabled = true): string {
  return JSON.stringify({
    name: `newsletter:${addr}`,
    enabled,
    matchers: [{ type: 'literal', field: 'to', value: addr }],
    actions: [{ type: 'worker', value: [INGEST_WORKER_NAME] }],
  });
}

// Returns the rule id whose "to" matcher equals `addr`, or null. Paginates.
async function findRoutingRuleId(env: Env, addr: string): Promise<string | null> {
  let page = 1;
  for (;;) {
    const body = await cfJson(env, routingRulesPath(env, `?page=${page}&per_page=50`));
    for (const r of body.result ?? []) {
      const matched = (r.matchers ?? []).some(
        (mm: { field?: string; value?: string }) =>
          mm.field === 'to' && String(mm.value ?? '').toLowerCase() === addr,
      );
      if (matched) return r.id ?? r.tag ?? null;
    }
    const info = body.result_info;
    if (!info || page >= (info.total_pages ?? 1)) return null;
    page++;
  }
}

async function lookupRoutingRule(env: Env, addr: string): Promise<{ id: string | null; warning?: string }> {
  if (!routingReady(env)) {
    return {
      id: null,
      warning: 'Email Routing not configured — add the rule manually (set CF_API_TOKEN + EMAIL_ROUTING_ZONE_ID to automate).',
    };
  }
  try {
    return { id: await findRoutingRuleId(env, addr) };
  } catch (e) {
    return { id: null, warning: `Email Routing rule not created: ${(e as Error).message}` };
  }
}

async function createRoutingRule(
  env: Env,
  addr: string,
  lookup: { id: string | null; warning?: string },
): Promise<string | undefined> {
  if (lookup.warning) return lookup.warning;
  if (lookup.id) return undefined;
  try {
    await cfJson(env, routingRulesPath(env), { method: 'POST', body: ruleBody(addr) });
    return undefined;
  } catch (e) {
    return `Email Routing rule not created: ${(e as Error).message}`;
  }
}

async function moveRoutingRule(
  env: Env,
  oldAddr: string,
  newAddr: string,
  enabled = true,
): Promise<string | undefined> {
  if (oldAddr === newAddr) return undefined;
  if (!routingReady(env)) {
    return 'Email Routing not configured — update the rule manually.';
  }
  try {
    const id = await findRoutingRuleId(env, oldAddr);
    if (id) {
      await cfJson(env, routingRulesPath(env, `/${id}`), { method: 'PUT', body: ruleBody(newAddr, enabled) });
    } else {
      await cfJson(env, routingRulesPath(env), { method: 'POST', body: ruleBody(newAddr, enabled) });
    }
    return undefined;
  } catch (e) {
    return `Email Routing rule not updated: ${(e as Error).message}`;
  }
}

// Flips an existing rule's `enabled` flag to match the newsletter's state.
async function setRoutingRuleEnabled(
  env: Env,
  addr: string,
  enabled: boolean,
): Promise<string | undefined> {
  if (!routingReady(env)) {
    return `Email Routing not configured — ${enabled ? 'enable' : 'disable'} the rule manually.`;
  }
  try {
    const id = await findRoutingRuleId(env, addr);
    if (id) {
      await cfJson(env, routingRulesPath(env, `/${id}`), { method: 'PUT', body: ruleBody(addr, enabled) });
    }
    return undefined;
  } catch (e) {
    return `Email Routing rule not ${enabled ? 'enabled' : 'disabled'}: ${(e as Error).message}`;
  }
}

async function deleteRoutingRule(env: Env, addr: string): Promise<string | undefined> {
  if (!routingReady(env)) return undefined;
  try {
    const id = await findRoutingRuleId(env, addr);
    if (id) await cfJson(env, routingRulesPath(env, `/${id}`), { method: 'DELETE' });
    return undefined;
  } catch (e) {
    return `Email Routing rule not deleted: ${(e as Error).message}`;
  }
}

// -------- Cloudflare Access "Emails" list sync --------
//
// Console users authenticate through a Cloudflare Access application whose
// policy admits an account-scoped Zero Trust list of emails. As users are
// added/removed in the console we keep that list in sync. Like the routing
// helpers above these are best-effort: they return a human-readable warning
// string on failure (or when unconfigured) rather than throwing, so user CRUD
// always succeeds even if the list update does not. The list holds every
// console user regardless of role (both admins and super_admins sign in).

function listSyncReady(env: Env): boolean {
  return Boolean(env.CF_ZT_API_TOKEN && env.ACCESS_ACCOUNT_ID && env.ACCESS_LIST_ID);
}

function listPath(env: Env, suffix = ''): string {
  return `${CF_API}/accounts/${env.ACCESS_ACCOUNT_ID}/gateway/lists/${env.ACCESS_LIST_ID}${suffix}`;
}

async function cfZtJson(env: Env, urlStr: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(urlStr, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: {
      authorization: `Bearer ${env.CF_ZT_API_TOKEN}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body?.success === false) {
    const msg =
      (body?.errors ?? []).map((e: { message?: string }) => e.message).filter(Boolean).join('; ') ||
      `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

async function addEmailToAccessList(env: Env, email: string): Promise<string | undefined> {
  if (!listSyncReady(env)) {
    return `Access list not configured — add ${email} to the Access list manually (set CF_ZT_API_TOKEN + ACCESS_ACCOUNT_ID + ACCESS_LIST_ID to automate).`;
  }
  try {
    await cfZtJson(env, listPath(env), {
      method: 'PATCH',
      body: JSON.stringify({ append: [{ value: email }] }),
    });
    return undefined;
  } catch (e) {
    return `Access list not updated (add ${email}): ${(e as Error).message}`;
  }
}

async function removeEmailFromAccessList(env: Env, email: string): Promise<string | undefined> {
  if (!listSyncReady(env)) {
    return `Access list not configured — remove ${email} from the Access list manually.`;
  }
  try {
    await cfZtJson(env, listPath(env), {
      method: 'PATCH',
      body: JSON.stringify({ remove: [email] }),
    });
    return undefined;
  } catch (e) {
    return `Access list not updated (remove ${email}): ${(e as Error).message}`;
  }
}

// Returns the lower-cased email values currently in the Access list. Paginates.
async function fetchAccessListEmails(env: Env): Promise<string[]> {
  const out: string[] = [];
  let page = 1;
  for (;;) {
    const body = await cfZtJson(env, listPath(env, `/items?page=${page}&per_page=1000`));
    for (const it of body.result ?? []) {
      const v = String(it.value ?? '').toLowerCase();
      if (v) out.push(v);
    }
    const info = body.result_info;
    if (!info || page >= (info.total_pages ?? 1)) break;
    page++;
  }
  return out;
}

// Makes the Access Emails list match the admins table (D1 is authoritative):
// appends provisioned users missing from the list and removes list entries that
// are no longer console users. Caller must ensure listSyncReady(env). Throws on
// API failure. Returns how many entries were added/removed.
async function reconcileAccessList(env: Env): Promise<{ added: number; removed: number }> {
  const { results } = await env.DB.prepare('SELECT email FROM admins').all<{ email: string }>();
  const desired = new Set((results ?? []).map((r) => r.email.toLowerCase()));
  const current = new Set(await fetchAccessListEmails(env));
  const append = [...desired].filter((e) => !current.has(e));
  const remove = [...current].filter((e) => !desired.has(e));
  if (append.length || remove.length) {
    await cfZtJson(env, listPath(env), {
      method: 'PATCH',
      body: JSON.stringify({ append: append.map((value) => ({ value })), remove }),
    });
  }
  return { added: append.length, removed: remove.length };
}

// Bare mailbox from a "Name <addr>" or plain "addr" From header.
function extractAddr(header: string): string {
  const m = /<([^>]+)>\s*$/.exec(header.trim());
  return (m ? m[1]! : header).trim();
}

// Logo for console emails, attached inline: the uploaded branding logo when it
// is a PNG or JPEG (WebP isn't shown by several mail clients), otherwise the
// application's own logo. Best effort: on any failure the email has no logo.
async function emailLogo(env: Env, consoleUrl: string): Promise<AttachmentPart | undefined> {
  try {
    const branded = await env.ASSETS_R2.get(BRANDING_LOGO_KEY);
    const type = branded?.httpMetadata?.contentType ?? '';
    if (branded && (type === 'image/png' || type === 'image/jpeg')) {
      return { filename: type === 'image/png' ? 'logo.png' : 'logo.jpg', contentType: type, bytes: new Uint8Array(await branded.arrayBuffer()), contentId: 'logo', disposition: 'inline' };
    }
    await branded?.body.cancel();
    const res = await env.ASSETS.fetch(new Request(`${consoleUrl}/favicon.png`));
    if (!res.ok) return undefined;
    return { filename: 'logo.png', contentType: 'image/png', bytes: new Uint8Array(await res.arrayBuffer()), contentId: 'logo', disposition: 'inline' };
  } catch {
    return undefined;
  }
}

// Best-effort notification to a console user when they are added or removed.
// Returns a warning string on failure (never throws) so user CRUD is not blocked.
async function notifyUser(
  env: Env,
  email: string,
  role: Role,
  event: 'added' | 'removed',
): Promise<string | undefined> {
  const baseDomain = env.BASE_DOMAIN;
  if (!env.SEND_EMAIL || !baseDomain) {
    return `Notification email not sent to ${email} (SEND_EMAIL binding or sending domain not configured).`;
  }
  try {
    const fromAddr = consoleSender(baseDomain);
    const consoleUrl = `https://console.${baseDomain}`;
    const logo = await emailLogo(env, consoleUrl);
    // A new newsletter admin is told which newsletters they manage.
    const newsletters = event === 'added' && role !== 'super_admin'
      ? ((await env.DB
        .prepare('SELECT n.name FROM admins_newsletters an JOIN newsletters n ON n.id = an.newsletter_id WHERE an.email = ? ORDER BY n.name')
        .bind(email)
        .all<{ name: string }>()).results ?? []).map((r) => r.name)
      : [];
    const { subject, text, html } = consoleAccessEmail({
      event, role: role === 'super_admin' ? 'super_admin' : 'admin', email, consoleUrl, logoCid: logo?.contentId, newsletters,
    });
    const raw = buildEmail({
      from: fromAddr,
      to: email,
      subject,
      messageId: `${crypto.randomUUID()}@${baseDomain}`,
      text,
      html,
      attachments: logo ? [logo] : [],
    });
    await env.SEND_EMAIL.send(new EmailMessage(fromAddr, email, raw));
    return undefined;
  } catch (e) {
    return `Notification email to ${email} failed: ${(e as Error).message}`;
  }
}

async function serveMedia(req: Request, env: Env, url: URL): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice('/media/'.length));
  if (!key || key.includes('..')) {
    return new Response('not found', { status: 404 });
  }
  const obj = await env.ASSETS_R2.get(key);
  if (!obj) return new Response('not found', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  // GUI media is small and rarely changes; let the browser cache it.
  headers.set('cache-control', 'public, max-age=3600');
  if (!headers.has('content-type')) {
    headers.set('content-type', guessContentType(key));
  }

  // Honour conditional requests so repeat loads are cheap.
  if (req.headers.get('if-none-match') === obj.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(obj.body, { headers });
}

function guessContentType(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    case 'ico':
      return 'image/x-icon';
    default:
      return 'application/octet-stream';
  }
}

/** Remove tags that could redirect or embed documents from campaign HTML shown in the approval preview. */
export function stripPreviewTags(html: string): string {
  let out = html;
  for (let i = 0; i < 4; i++) {
    const next = out
      .replace(/<\s*(meta|base|link)\b[^>]*>/gi, '')
      .replace(/<\s*(iframe|frame|frameset|object|embed|applet|form)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*\/?\s*(iframe|frame|frameset|object|embed|applet|form|meta|base|link)\b[^>]*>/gi, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

// Quote a CSV field if it contains a comma, quote, or newline (RFC 4180).
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// Normalise a SQLite datetime ("YYYY-MM-DD HH:MM:SS") to ISO "YYYY-MM-DDTHH:MMZ".
function fmtDate(s: string | null | undefined): string {
  if (!s) return '';
  return s.replace(' ', 'T').slice(0, 16) + 'Z';
}

// Split a single CSV line into fields, honouring RFC-4180 double-quoting
// (quoted fields may contain commas; "" is an escaped quote).
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

// Parse a loose boolean ("true"/"1"/"yes"/"y" => true, everything else false).
function cleanName(value: unknown): string | null {
  return typeof value === 'string' ? sanitizeDisplayName(value).slice(0, 100) || null : null;
}

function parseBool(value: string | undefined): boolean {
  return /^(true|1|yes|y)$/i.test((value ?? '').trim());
}
