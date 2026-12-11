// Machine API (/api/v1): authenticates Cloudflare Access service tokens, maps a
// stable allow-list of routes onto the console handlers, and adds the
// subscriber/author endpoints built for integrations (upsert, bulk, by-email).
//
// Requests reach this code only after Cloudflare Access accepted a service
// token and forwarded `Cf-Access-Jwt-Assertion`. Verification here is strict
// and fails closed: no recorded Access config, an invalid token, an unknown,
// disabled or expired client — all rejected. Nothing outside the allow-list in
// `routeV1` is reachable with a token.

import { accessConfig, verifyAccessJwt } from './access-jwt';
import { writeLog } from '../../../shared/db';

export const API_ENABLED_SETTING = 'API_ACCESS_ENABLED';
export const ACCOUNT_SCOPE = '*';

export type Level = 'read' | 'edit';

export interface ApiPrincipal {
  id: string;
  clientId: string;
  name: string;
  expiresAt: string | null;
  /** Level granted on every newsletter, or null. */
  account: Level | null;
  /** Levels granted on individual newsletters. */
  newsletters: Map<string, Level>;
}

export function levelFor(p: ApiPrincipal, newsletterId: string): Level | null {
  const specific = p.newsletters.get(newsletterId) ?? null;
  return p.account === 'edit' || specific === 'edit' ? 'edit' : p.account ?? specific;
}

export type PrincipalResult =
  | { ok: true; principal: ApiPrincipal }
  | { ok: false; status: number; code: string; message: string; client?: string };

const fail = (status: number, code: string, message: string, client?: string): PrincipalResult => ({ ok: false, status, code, message, client });

const sqlTime = (value: string) => Date.parse(value.replace(' ', 'T') + 'Z');

export async function apiAccessEnabled(db: D1Database): Promise<boolean> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(API_ENABLED_SETTING).first<{ value: string }>();
  return row?.value === 'true';
}

export async function loadGrants(db: D1Database, apiClientId: string): Promise<Pick<ApiPrincipal, 'account' | 'newsletters'>> {
  const { results } = await db
    .prepare('SELECT newsletter_id, level FROM api_client_grants WHERE api_client_id = ?')
    .bind(apiClientId)
    .all<{ newsletter_id: string; level: Level }>();
  let account: Level | null = null;
  const newsletters = new Map<string, Level>();
  for (const g of results ?? []) {
    if (g.newsletter_id === ACCOUNT_SCOPE) account = g.level;
    else newsletters.set(g.newsletter_id, g.level);
  }
  return { account, newsletters };
}

/**
 * Identifies the service token behind a request. Strict: the Access token must
 * verify against the recorded team and audience, must carry no user identity
 * (`email`), and its `common_name` must match an enabled, unexpired client.
 */
export async function resolveApiPrincipal(req: Request, db: D1Database, fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<PrincipalResult> {
  const jwt = req.headers.get('cf-access-jwt-assertion');
  if (!jwt) return fail(401, 'unauthorized', 'Missing Cloudflare Access service token.');
  let config;
  try {
    config = await accessConfig(db);
  } catch {
    return fail(503, 'unavailable', 'Access configuration could not be read.');
  }
  if (!config) return fail(401, 'unauthorized', 'Service token verification is not configured for this console.');
  let claims;
  try {
    claims = await verifyAccessJwt(jwt, config, fetcher, nowMs / 1000);
  } catch {
    return fail(503, 'unavailable', 'Access signing keys could not be loaded.');
  }
  if (!claims || claims.email || typeof claims.common_name !== 'string' || !claims.common_name) {
    return fail(401, 'unauthorized', 'Invalid service token.');
  }
  const enabled = await apiAccessEnabled(db);
  const row = await db
    .prepare('SELECT id, client_id, name, expires_at, disabled FROM api_clients WHERE client_id = ?')
    .bind(claims.common_name)
    .first<{ id: string; client_id: string; name: string; expires_at: string | null; disabled: number }>();
  if (!row) return fail(401, 'unauthorized', 'Unknown service token.');
  if (!enabled) return fail(403, 'api_disabled', 'API access is disabled for this console.', `${row.name} (${row.client_id})`);
  if (row.disabled) return fail(403, 'client_disabled', 'This API token is disabled.', `${row.name} (${row.client_id})`);
  if (row.expires_at && sqlTime(row.expires_at) <= nowMs) return fail(401, 'token_expired', 'This API token has expired.', `${row.name} (${row.client_id})`);
  const grants = await loadGrants(db, row.id);
  return { ok: true, principal: { id: row.id, clientId: row.client_id, name: row.name, expiresAt: row.expires_at, ...grants } };
}

// ---- last-used tracking and burst protection (best effort, per isolate) ----

const touched = new Map<string, number>();
const TOUCH_INTERVAL_MS = 60_000;

export async function touchClient(db: D1Database, id: string, ip: string | null, nowMs = Date.now()): Promise<void> {
  if (nowMs - (touched.get(id) ?? 0) < TOUCH_INTERVAL_MS) return;
  touched.set(id, nowMs);
  await db.prepare("UPDATE api_clients SET last_used_at = datetime('now'), last_ip = ? WHERE id = ?").bind(ip, id).run();
}

export const RATE_LIMIT_PER_MINUTE = 600;
const windows = new Map<string, { start: number; count: number }>();

/** Returns seconds to wait when the client exceeded its per-minute budget, else 0. */
export function rateLimit(id: string, nowMs = Date.now(), limit = RATE_LIMIT_PER_MINUTE): number {
  let w = windows.get(id);
  if (!w || nowMs - w.start >= 60_000) {
    w = { start: nowMs, count: 0 };
    windows.set(id, w);
  }
  w.count++;
  return w.count > limit ? Math.max(1, Math.ceil((w.start + 60_000 - nowMs) / 1000)) : 0;
}

const refusals = new Map<string, number>();
function refusalDue(key: string, nowMs = Date.now()): boolean {
  if (nowMs - (refusals.get(key) ?? 0) < 5 * 60_000) return false;
  refusals.set(key, nowMs);
  return true;
}

export function resetApiCaches(): void {
  refusals.clear();
  touched.clear();
  windows.clear();
}

// ---- routing ----

export type V1Route =
  | { kind: 'me' }
  | { kind: 'delegate'; path: string; nid?: string; /** account-level edit needed (create/delete newsletters) */ account?: boolean; confirm?: boolean }
  | { kind: 'native'; name: NativeName; nid: string; arg?: string };

export type NativeName =
  | 'subscriber_create' | 'subscriber_bulk' | 'subscriber_get_email' | 'subscriber_put_email' | 'subscriber_delete_email'
  | 'subscriber_get_id' | 'author_get' | 'author_put';

type Spec = { re: RegExp; methods: Record<string, (m: RegExpExecArray) => V1Route> };

const seg = '([^/]+)';
const d = (path: (m: RegExpExecArray) => string, extra: Partial<Extract<V1Route, { kind: 'delegate' }>> = {}) =>
  (m: RegExpExecArray): V1Route => ({ kind: 'delegate', path: path(m), nid: m[1] ? decodeURIComponent(m[1]) : undefined, ...extra });
const n = (name: NativeName, argIdx?: number) => (m: RegExpExecArray): V1Route => ({
  kind: 'native', name, nid: decodeURIComponent(m[1]!), arg: argIdx ? decodeURIComponent(m[argIdx]!) : undefined,
});

const SPECS: Spec[] = [
  { re: /^\/me$/, methods: { GET: () => ({ kind: 'me' }) } },
  {
    re: /^\/newsletters$/,
    methods: {
      GET: () => ({ kind: 'delegate', path: '/api/newsletters' }),
      POST: () => ({ kind: 'delegate', path: '/api/newsletters', account: true }),
    },
  },
  {
    re: new RegExp(`^/newsletters/${seg}$`),
    methods: {
      GET: d((m) => `/api/newsletters/${m[1]}`),
      PATCH: d((m) => `/api/newsletters/${m[1]}`),
      DELETE: d((m) => `/api/newsletters/${m[1]}`, { account: true, confirm: true }),
    },
  },
  { re: new RegExp(`^/newsletters/${seg}/authors$`), methods: { GET: d((m) => `/api/newsletters/${m[1]}/authors`), POST: d((m) => `/api/newsletters/${m[1]}/authors`) } },
  { re: new RegExp(`^/newsletters/${seg}/authors/export$`), methods: { GET: d((m) => `/api/newsletters/${m[1]}/authors/export`) } },
  { re: new RegExp(`^/newsletters/${seg}/authors/import$`), methods: { POST: d((m) => `/api/newsletters/${m[1]}/authors/import`) } },
  {
    re: new RegExp(`^/newsletters/${seg}/authors/${seg}$`),
    methods: {
      GET: n('author_get', 2),
      PUT: n('author_put', 2),
      PATCH: d((m) => `/api/newsletters/${m[1]}/authors/${m[2]}`),
      DELETE: d((m) => `/api/newsletters/${m[1]}/authors/${m[2]}`),
    },
  },
  { re: new RegExp(`^/newsletters/${seg}/subscribers$`), methods: { GET: d((m) => `/api/newsletters/${m[1]}/subscribers`), POST: n('subscriber_create') } },
  { re: new RegExp(`^/newsletters/${seg}/subscribers/export$`), methods: { GET: d((m) => `/api/newsletters/${m[1]}/subscribers/export`) } },
  { re: new RegExp(`^/newsletters/${seg}/subscribers/import$`), methods: { POST: d((m) => `/api/newsletters/${m[1]}/subscribers/import`) } },
  { re: new RegExp(`^/newsletters/${seg}/subscribers/bulk$`), methods: { POST: n('subscriber_bulk') } },
  {
    re: new RegExp(`^/newsletters/${seg}/subscribers/by-email/${seg}$`),
    methods: { GET: n('subscriber_get_email', 2), PUT: n('subscriber_put_email', 2), DELETE: n('subscriber_delete_email', 2) },
  },
  {
    re: new RegExp(`^/newsletters/${seg}/subscribers/(\\d+)$`),
    methods: {
      GET: n('subscriber_get_id', 2),
      PATCH: d((m) => `/api/newsletters/${m[1]}/subscribers/${m[2]}`),
      DELETE: d((m) => `/api/newsletters/${m[1]}/subscribers/${m[2]}`),
    },
  },
  { re: new RegExp(`^/newsletters/${seg}/subscribers/(\\d+)/resend-confirmation$`), methods: { POST: d((m) => `/api/newsletters/${m[1]}/subscribers/${m[2]}/resend-confirmation`) } },
];

/** The route for a /api/v1 request path (without the prefix), 'method' for a known path with another method, null when unknown. */
export function routeV1(method: string, path: string): V1Route | 'method' | null {
  for (const spec of SPECS) {
    const m = spec.re.exec(path);
    if (!m) continue;
    const build = spec.methods[method];
    return build ? build(m) : 'method';
  }
  return null;
}

/** Every method/path pattern in the allow-list (used to keep the OpenAPI document in sync). */
export function v1Operations(): Array<{ method: string; pattern: string }> {
  const out: Array<{ method: string; pattern: string }> = [];
  for (const spec of SPECS) {
    const pattern = spec.re.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)|\(\\d\+\)/g, '{}');
    for (const method of Object.keys(spec.methods)) out.push({ method, pattern });
  }
  return out;
}

// ---- responses ----

const CODES: Record<number, string> = {
  400: 'invalid_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 405: 'method_not_allowed',
  409: 'conflict', 413: 'payload_too_large', 429: 'rate_limited', 503: 'unavailable',
};

export function v1Error(status: number, code: string | null, message: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { error: { code: code ?? CODES[status] ?? (status >= 500 ? 'internal_error' : 'error'), message } },
    { status, headers: { 'cache-control': 'no-store', 'x-api-version': '1', ...headers } },
  );
}

const BOOLEAN_FIELDS = new Set([
  'enabled', 'allow_public_signup', 'tracking_enabled', 'require_approval', 'reply_to_author', 'mail_merge_enabled',
  'mail_merge_incoming', 'footer_incoming', 'tracking_consent', 'verified',
]);

/** Public representation: booleans instead of 0/1, snake_case pagination. */
export function publicShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicShape);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'nextCursor') out.next_cursor = v;
    else if (k === 'enabledTotal' || k === 'filteredTotal') continue;
    else if (BOOLEAN_FIELDS.has(k) && (v === 0 || v === 1)) out[k] = v === 1;
    else out[k] = publicShape(v);
  }
  if ('filteredTotal' in (value as object)) out.total = (value as Record<string, unknown>).filteredTotal;
  return out;
}

async function normalizeResponse(res: Response): Promise<Response> {
  const type = res.headers.get('content-type') ?? '';
  const headers = new Headers(res.headers);
  headers.set('x-api-version', '1');
  headers.set('cache-control', 'no-store');
  if (!type.includes('application/json')) return new Response(res.body, { status: res.status, headers });
  const body = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok) {
    if (body && typeof body.error === 'object') return new Response(JSON.stringify(body), { status: res.status, headers });
    const message = typeof body?.error === 'string' ? body.error : `Request failed (HTTP ${res.status}).`;
    const retry = res.headers.get('retry-after');
    return v1Error(res.status >= 500 ? 500 : res.status, typeof body?.code === 'string' ? body.code : null, res.status >= 500 ? 'The request could not be completed.' : message, retry ? { 'retry-after': retry } : {});
  }
  headers.delete('content-length');
  return new Response(JSON.stringify(publicShape(body)), { status: res.status, headers });
}

// ---- native handlers ----

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BULK_MAX = 500;
const SUBSCRIBER_COLUMNS =
  'id, email, first_name, last_name, full_name, tracking_consent, tracking_consent_at, verified, status, bounce_count, ' +
  'hard_bounce_count, soft_bounce_count, last_bounce_type, last_bounce_code, last_bounce_at, subscribed_at';

const cleanText = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export interface SubscriberInput {
  email: string;
  first_name?: string;
  last_name?: string | null;
  tracking_consent?: boolean;
  verified?: boolean;
  status?: 'active' | 'unsubscribed';
}

export function parseSubscriber(raw: unknown, forcedEmail?: string): { value: SubscriberInput } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Each subscriber must be an object.' };
  const b = raw as Record<string, unknown>;
  const emailRaw = forcedEmail ?? b.email;
  if (forcedEmail !== undefined && b.email !== undefined && String(b.email).trim().toLowerCase() !== forcedEmail.trim().toLowerCase()) {
    return { error: 'email in the body does not match the email in the URL.' };
  }
  const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return { error: 'A valid email is required.' };
  const value: SubscriberInput = { email };
  if ('first_name' in b) {
    const name = typeof b.first_name === 'string' ? cleanText(b.first_name, 100) : '';
    if (!name) return { error: 'first_name must be a non-empty string.' };
    value.first_name = name;
  }
  if ('last_name' in b) {
    if (b.last_name !== null && typeof b.last_name !== 'string') return { error: 'last_name must be a string or null.' };
    value.last_name = b.last_name === null ? null : cleanText(b.last_name as string, 100) || null;
  }
  for (const key of ['tracking_consent', 'verified'] as const) {
    if (!(key in b)) continue;
    if (typeof b[key] !== 'boolean') return { error: `${key} must be a boolean.` };
    value[key] = b[key] as boolean;
  }
  if ('status' in b) {
    if (b.status !== 'active' && b.status !== 'unsubscribed') return { error: "status must be 'active' or 'unsubscribed'." };
    value.status = b.status;
  }
  return { value };
}

interface ExistingSubscriber { email: string; status: string; first_name: string | null; last_name: string | null; verified: number; tracking_consent: number }

export interface UpsertOutcome { email: string; result: 'created' | 'updated' | 'unchanged' | 'failed'; error?: string }

/** Creates or updates subscribers. Only the provided fields change on existing rows; status is never touched unless given. */
export async function upsertSubscribers(db: D1Database, nid: string, rows: Array<{ value: SubscriberInput } | { error: string }>): Promise<UpsertOutcome[]> {
  const parsed = rows.map((r) => ('value' in r ? r.value : null));
  const emails = [...new Set(parsed.filter((p): p is SubscriberInput => !!p).map((p) => p.email))];
  const existing = new Map<string, ExistingSubscriber>();
  for (let i = 0; i < emails.length; i += 90) {
    const chunk = emails.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT email, status, first_name, last_name, verified, tracking_consent FROM subscribers WHERE newsletter_id = ? AND LOWER(email) IN (${chunk.map(() => '?').join(',')})`)
      .bind(nid, ...chunk)
      
      .all<ExistingSubscriber>();
    for (const r of results ?? []) existing.set(r.email.toLowerCase(), r);
  }
  const outcomes: UpsertOutcome[] = [];
  const statements: D1PreparedStatement[] = [];
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const input = parsed[index];
    if (!input) { outcomes.push({ email: '', result: 'failed', error: (row as { error: string }).error }); return; }
    if (seen.has(input.email)) { outcomes.push({ email: input.email, result: 'failed', error: 'Duplicate email in the request.' }); return; }
    seen.add(input.email);
    const current = existing.get(input.email);
    if (!current) {
      if (!input.first_name) { outcomes.push({ email: input.email, result: 'failed', error: 'first_name is required for new subscribers.' }); return; }
      const consent = input.tracking_consent ? 1 : 0;
      const status = input.status ?? 'active';
      statements.push(db.prepare(
        "INSERT INTO subscribers (newsletter_id, email, first_name, last_name, tracking_consent, tracking_consent_at, verified, status, unsubscribed_at, token) " +
          "VALUES (?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') END, ?, ?, CASE WHEN ? = 'unsubscribed' THEN datetime('now') END, ?) " +
          'ON CONFLICT(newsletter_id, email) DO NOTHING',
      ).bind(nid, input.email, input.first_name, input.last_name ?? null, consent, consent, input.verified ? 1 : 0, status, status, crypto.randomUUID()));
      outcomes.push({ email: input.email, result: 'created' });
      return;
    }
    const sets: string[] = [];
    const binds: unknown[] = [];
    if (input.first_name !== undefined && input.first_name !== current.first_name) { sets.push('first_name = ?'); binds.push(input.first_name); }
    if (input.last_name !== undefined && input.last_name !== current.last_name) { sets.push('last_name = ?'); binds.push(input.last_name); }
    if (input.verified !== undefined && Number(input.verified) !== current.verified) { sets.push('verified = ?'); binds.push(input.verified ? 1 : 0); }
    if (input.tracking_consent !== undefined && Number(input.tracking_consent) !== current.tracking_consent) {
      sets.push('tracking_consent = ?', input.tracking_consent
        ? "tracking_consent_at = CASE WHEN tracking_consent = 1 THEN tracking_consent_at ELSE datetime('now') END"
        : 'tracking_consent_at = NULL');
      binds.push(input.tracking_consent ? 1 : 0);
    }
    if (input.status && input.status !== current.status) {
      sets.push('status = ?');
      binds.push(input.status);
      if (input.status === 'unsubscribed') sets.push("unsubscribed_at = datetime('now')", 'verified = 0');
      else sets.push('bounce_count = 0', 'hard_bounce_count = 0', 'soft_bounce_count = 0', 'last_bounce_type = NULL', 'last_bounce_code = NULL', 'last_bounce_at = NULL');
    }
    if (!sets.length) { outcomes.push({ email: input.email, result: 'unchanged' }); return; }
    statements.push(db.prepare(`UPDATE subscribers SET ${sets.join(', ')} WHERE newsletter_id = ? AND email = ?`).bind(...binds, nid, current.email));
    outcomes.push({ email: input.email, result: 'updated' });
  });
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return outcomes;
}

async function readJson(req: Request): Promise<{ value: unknown } | { error: Response }> {
  try {
    return { value: await req.json() };
  } catch {
    return { error: v1Error(400, 'invalid_json', 'The request body must be valid JSON.') };
  }
}

async function subscriberBy(db: D1Database, nid: string, by: { email: string } | { id: number }): Promise<Record<string, unknown> | null> {
  const [where, bind] = 'email' in by ? ['LOWER(email) = ?', by.email.toLowerCase()] : ['id = ?', by.id];
  return db.prepare(`SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers WHERE newsletter_id = ? AND ${where}`).bind(nid, bind).first();
}

async function runNative(route: Extract<V1Route, { kind: 'native' }>, req: Request, db: D1Database): Promise<Response> {
  const { nid, arg } = route;
  const ok = (body: unknown, status = 200) => Response.json(body, { status });
  if (['subscriber_create', 'subscriber_put_email', 'subscriber_bulk', 'subscriber_delete_email'].includes(route.name)) {
    const internal = await db.prepare('SELECT is_internal FROM newsletters WHERE id = ?').bind(nid).first<{ is_internal: number }>();
    if (internal?.is_internal === 1) return v1Error(409, null, 'The subscribers of an internal newsletter come from its mailing lists and cannot be edited.');
  }
  switch (route.name) {
    case 'subscriber_get_email': {
      const row = await subscriberBy(db, nid, { email: arg! });
      return row ? ok(row) : v1Error(404, null, 'Subscriber not found.');
    }
    case 'subscriber_get_id': {
      const row = await subscriberBy(db, nid, { id: Number(arg) });
      return row ? ok(row) : v1Error(404, null, 'Subscriber not found.');
    }
    case 'subscriber_delete_email': {
      const res = await db.prepare('DELETE FROM subscribers WHERE newsletter_id = ? AND LOWER(email) = ?').bind(nid, arg!.toLowerCase()).run();
      return res.meta?.changes ? ok({ ok: true }) : v1Error(404, null, 'Subscriber not found.');
    }
    case 'subscriber_create':
    case 'subscriber_put_email': {
      const body = await readJson(req);
      if ('error' in body) return body.error;
      const parsed = parseSubscriber(body.value, route.name === 'subscriber_put_email' ? arg : undefined);
      if ('error' in parsed) return v1Error(400, null, parsed.error);
      const [outcome] = await upsertSubscribers(db, nid, [parsed]);
      if (outcome!.result === 'failed') return v1Error(400, null, outcome!.error!);
      return ok(await subscriberBy(db, nid, { email: parsed.value.email }), outcome!.result === 'created' ? 201 : 200);
    }
    case 'subscriber_bulk': {
      const body = await readJson(req);
      if ('error' in body) return body.error;
      const list = (body.value as { subscribers?: unknown })?.subscribers;
      if (!Array.isArray(list) || list.length === 0) return v1Error(400, null, 'subscribers must be a non-empty array.');
      if (list.length > BULK_MAX) return v1Error(400, null, `At most ${BULK_MAX} subscribers per request.`);
      const outcomes = await upsertSubscribers(db, nid, list.map((item) => parseSubscriber(item)));
      const count = (r: UpsertOutcome['result']) => outcomes.filter((o) => o.result === r).length;
      return ok({
        created: count('created'), updated: count('updated'), unchanged: count('unchanged'),
        failed: outcomes.flatMap((o, index) => (o.result === 'failed' ? [{ index, email: o.email || null, error: o.error }] : [])),
      });
    }
    case 'author_get': {
      const row = await db.prepare('SELECT email, name, created_at FROM authors WHERE newsletter_id = ? AND email = ?').bind(nid, arg!.toLowerCase()).first();
      return row ? ok(row) : v1Error(404, null, 'Author not found.');
    }
    case 'author_put': {
      const email = arg!.trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) return v1Error(400, null, 'A valid email is required.');
      const body = await readJson(req);
      if ('error' in body) return body.error;
      const b = (body.value ?? {}) as { name?: unknown };
      if (b.name !== undefined && b.name !== null && typeof b.name !== 'string') return v1Error(400, null, 'name must be a string or null.');
      const name = typeof b.name === 'string' ? cleanText(b.name, 100) || null : null;
      const exists = await db.prepare('SELECT 1 FROM authors WHERE newsletter_id = ? AND email = ?').bind(nid, email).first();
      await db.prepare('INSERT INTO authors (newsletter_id, email, name) VALUES (?, ?, ?) ON CONFLICT(newsletter_id, email) DO UPDATE SET name = excluded.name').bind(nid, email, name).run();
      return ok(await db.prepare('SELECT email, name, created_at FROM authors WHERE newsletter_id = ? AND email = ?').bind(nid, email).first(), exists ? 200 : 201);
    }
  }
}

// ---- entry point ----

const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Reads a request body, giving up (null) as soon as it exceeds `max` bytes, even without a Content-Length header. */
export async function readBounded(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Largest page of newsletters one request may ask for (each newsletter's counts are computed per row). */
export const NEWSLETTERS_PAGE_MAX = 100;

export type Delegate = (req: Request, principal: ApiPrincipal) => Promise<Response>;

export async function handleV1(req: Request, db: D1Database, ctx: Pick<ExecutionContext, 'waitUntil'>, delegate: Delegate, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.slice('/api/v1'.length) || '/';
  const resolved = await resolveApiPrincipal(req, db, fetcher);
  if (!resolved.ok) {
    // A recognised token being refused is worth a log line (at most one per token and reason every 5 minutes).
    if (resolved.client && refusalDue(`${resolved.client}|${resolved.code}`)) {
      ctx.waitUntil(writeLog(db, { level: 'warn', source: 'api', event: 'request_refused', message: `${resolved.client}: ${req.method} ${path} refused (${resolved.code})`, detail: { client: resolved.client, code: resolved.code, ip: req.headers.get('cf-connecting-ip') } }));
    }
    return v1Error(resolved.status, resolved.code, resolved.message);
  }
  const { principal } = resolved;
  const wait = rateLimit(principal.id);
  if (wait) return v1Error(429, 'rate_limited', 'Too many requests.', { 'retry-after': String(wait) });
  ctx.waitUntil(touchClient(db, principal.id, req.headers.get('cf-connecting-ip')).catch(() => {}));

  const method = req.method.toUpperCase();
  const route = routeV1(method, path);
  if (route === null) return v1Error(404, 'not_found', 'Unknown endpoint.');
  if (route === 'method') return v1Error(405, null, 'Method not allowed for this endpoint.');
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return v1Error(413, null, 'Request body too large.');
  let request = req;
  if (method !== 'GET' && method !== 'HEAD') {
    const bytes = await readBounded(req, MAX_BODY_BYTES);
    if (!bytes) return v1Error(413, null, 'Request body too large.');
    request = new Request(req.url, { method, headers: req.headers, body: bytes.byteLength ? bytes : undefined });
  }

  const mutating = method !== 'GET';
  const nid = route.kind === 'me' ? undefined : route.nid;
  const finish = (res: Response): Response => {
    if (mutating) {
      ctx.waitUntil(writeLog(db, {
        level: res.status >= 500 ? 'error' : 'info', source: 'api', event: 'request',
        // Deleting a newsletter removes its log rows, so its own deletion is logged without the id column.
        newsletterId: route.kind === 'delegate' && route.confirm ? null : nid ?? null,
        message: `${principal.name}: ${method} ${path} -> ${res.status}`,
        detail: { client: principal.clientId, ip: req.headers.get('cf-connecting-ip') },
      }));
    }
    return res;
  };

  try {
    if (route.kind === 'me') {
      return finish(Response.json({
        name: principal.name, client_id: principal.clientId, expires_at: principal.expiresAt,
        grants: [
          ...(principal.account ? [{ scope: 'account', level: principal.account }] : []),
          ...[...principal.newsletters].map(([newsletter_id, level]) => ({ scope: 'newsletter', newsletter_id, level })),
        ],
      }, { headers: { 'cache-control': 'no-store', 'x-api-version': '1' } }));
    }
    if (route.kind === 'delegate' && route.account) {
      if (principal.account !== 'edit') return finish(v1Error(403, 'forbidden', 'This operation requires account-level edit access.'));
    }
    if (nid !== undefined) {
      const level = levelFor(principal, nid);
      if (!level) return finish(v1Error(404, 'not_found', 'Newsletter not found.'));
      if (mutating && level !== 'edit') return finish(v1Error(403, 'forbidden', 'This token has read-only access to this newsletter.'));
      const exists = await db.prepare('SELECT 1 AS x FROM newsletters WHERE id = ?').bind(nid).first();
      if (!exists) return finish(v1Error(404, 'not_found', 'Newsletter not found.'));
      if (route.kind === 'delegate' && route.confirm && url.searchParams.get('confirm') !== nid) {
        return finish(v1Error(400, 'confirmation_required', 'Deleting a newsletter requires ?confirm=<newsletter id>.'));
      }
    }
    if (route.kind === 'native') return finish(await normalizeResponse(await runNative(route, request, db)));
    const internal = new URL(url);
    internal.pathname = route.path;
    internal.searchParams.delete('confirm');
    if (path === '/newsletters' && method === 'GET' && internal.searchParams.has('limit')) {
      internal.searchParams.set('limit', String(Math.min(Number(internal.searchParams.get('limit')) || 20, NEWSLETTERS_PAGE_MAX)));
    }
    return finish(await normalizeResponse(await delegate(new Request(internal, request), principal)));
  } catch (error) {
    if (error instanceof SyntaxError) return finish(v1Error(400, 'invalid_json', 'The request body must be valid JSON.'));
    console.error('API v1 request failed', error);
    return finish(v1Error(500, 'internal_error', 'The request could not be completed.'));
  }
}
