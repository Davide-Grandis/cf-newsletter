// Super-admin management of machine API access (Settings -> API access).
//
// Creates Cloudflare Access service tokens and keeps one managed Service Auth
// policy on the console's Access application listing exactly the tokens that
// may call /api/v1. The existing human (email) policies are never modified.
// The token secret is returned once by Cloudflare and is never stored.

import { ACCOUNT_SCOPE, API_ENABLED_SETTING, apiAccessEnabled, type Level } from './api-v1';
import { writeLog } from '../../../shared/db';

const CF_API = 'https://api.cloudflare.com/client/v4';
export const POLICY_NAME = 'cf-newsletter API (service tokens)';
const TOKEN_PREFIX = 'cf-newsletter api: ';
const MAX_CLIENTS = 25;
const MAX_GRANTS = 50;
const EXPIRY_DAYS = [30, 90, 180, 365];
const DEFAULT_EXPIRY_DAYS = 90;

export class ApiAccessError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface ApiAccessContext {
  db: D1Database;
  token?: string;
  account?: string;
  aud?: string;
  actor: string;
  fetcher?: typeof fetch;
}

interface CfResult<T> { success?: boolean; result?: T; errors?: Array<{ message?: string }>; result_info?: { total_pages?: number } }

async function cf<T>(ctx: ApiAccessContext, path: string, init: RequestInit = {}): Promise<T> {
  if (!ctx.token) throw new ApiAccessError('The Zero Trust API token (CF_ZT_API_TOKEN) is not configured.', 503);
  if (!ctx.account || !/^[a-f0-9]{32}$/i.test(ctx.account)) throw new ApiAccessError('The Cloudflare account is not configured.', 503);
  let res: Response;
  try {
    res = await (ctx.fetcher ?? fetch)(`${CF_API}/accounts/${ctx.account}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${ctx.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ApiAccessError('Cloudflare did not respond. Try again.', 502);
  }
  const body = await res.json().catch(() => ({})) as CfResult<T>;
  if (res.status === 401 || res.status === 403) {
    throw new ApiAccessError('The Zero Trust API token needs the permission "Zero Trust: Edit" (or "Access: Service Tokens Edit" and "Access: Apps and Policies Edit").', 403);
  }
  if (!res.ok || body.success === false) {
    const detail = (body.errors ?? []).map((e) => e.message).filter(Boolean).join('; ');
    throw new ApiAccessError(`Cloudflare rejected the request${detail ? `: ${detail}` : ` (HTTP ${res.status})`}.`, 502);
  }
  return body.result as T;
}

interface AccessApp { id: string; aud: string }
interface AccessPolicy { id: string; name: string; precedence?: number }
interface ServiceToken { id: string; client_id: string; client_secret?: string; expires_at?: string }

async function findApp(ctx: ApiAccessContext): Promise<AccessApp> {
  if (!ctx.aud) throw new ApiAccessError('The console Access application is not recorded (Access audience missing).', 503);
  for (let page = 1; page <= 20; page++) {
    const apps = await cf<AccessApp[]>(ctx, `/access/apps?per_page=100&page=${page}`);
    const hit = (apps ?? []).find((a) => a.aud === ctx.aud);
    if (hit) return hit;
    if (!apps || apps.length < 100) break;
  }
  throw new ApiAccessError('The console Access application was not found in this account.', 404);
}

/** Makes the managed policy list exactly the enabled, unexpired clients' tokens. */
export async function reconcilePolicy(ctx: ApiAccessContext): Promise<void> {
  const app = await findApp(ctx);
  const { results } = await ctx.db
    .prepare("SELECT id FROM api_clients WHERE disabled = 0 AND (expires_at IS NULL OR expires_at > datetime('now'))")
    .all<{ id: string }>();
  const ids = (results ?? []).map((r) => r.id);
  const policies = (await cf<AccessPolicy[]>(ctx, `/access/apps/${app.id}/policies`)) ?? [];
  const managed = policies.find((p) => p.name === POLICY_NAME);
  if (!ids.length) {
    if (managed) await cf(ctx, `/access/apps/${app.id}/policies/${managed.id}`, { method: 'DELETE' });
    return;
  }
  const body = {
    name: POLICY_NAME,
    decision: 'non_identity',
    include: ids.map((token_id) => ({ service_token: { token_id } })),
  };
  if (managed) {
    await cf(ctx, `/access/apps/${app.id}/policies/${managed.id}`, { method: 'PUT', body: JSON.stringify({ ...body, precedence: managed.precedence }) });
  } else {
    const precedence = Math.max(0, ...policies.map((p) => p.precedence ?? 0)) + 1;
    await cf(ctx, `/access/apps/${app.id}/policies`, { method: 'POST', body: JSON.stringify({ ...body, precedence }) });
  }
}

// ---- input validation ----

export interface GrantInput { scope: string; level: Level }

export async function parseGrants(db: D1Database, raw: unknown): Promise<GrantInput[]> {
  if (!Array.isArray(raw) || raw.length === 0) throw new ApiAccessError('Add at least one permission.');
  if (raw.length > MAX_GRANTS) throw new ApiAccessError(`At most ${MAX_GRANTS} permissions per token.`);
  const byScope = new Map<string, Level>();
  for (const g of raw as Array<{ scope?: unknown; newsletter_id?: unknown; level?: unknown }>) {
    if (g?.level !== 'read' && g?.level !== 'edit') throw new ApiAccessError("Each permission needs a level of 'read' or 'edit'.");
    const scope = g.scope === 'account' ? ACCOUNT_SCOPE : typeof g.newsletter_id === 'string' && g.scope === 'newsletter' ? g.newsletter_id : null;
    if (!scope) throw new ApiAccessError("Each permission needs scope 'account', or scope 'newsletter' with a newsletter_id.");
    if (byScope.get(scope) !== 'edit') byScope.set(scope, g.level);
  }
  const ids = [...byScope.keys()].filter((k) => k !== ACCOUNT_SCOPE);
  if (ids.length) {
    const { results } = await db.prepare(`SELECT id FROM newsletters WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<{ id: string }>();
    if ((results ?? []).length !== ids.length) throw new ApiAccessError('One of the selected newsletters does not exist.');
  }
  const account = byScope.get(ACCOUNT_SCOPE);
  // A newsletter grant that the account grant already covers adds nothing.
  return [...byScope].filter(([scope, level]) => scope === ACCOUNT_SCOPE || !(account === 'edit' || account === level)).map(([scope, level]) => ({ scope, level }));
}

async function ensureNameFree(db: D1Database, name: string, exceptId?: string): Promise<void> {
  const taken = await db.prepare('SELECT 1 AS x FROM api_clients WHERE name = ? COLLATE NOCASE AND id IS NOT ?').bind(name, exceptId ?? null).first();
  if (taken) throw new ApiAccessError('A token with this name already exists.', 409);
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 3 || name.length > 60 || /[\u0000-\u001f<>]/.test(name)) throw new ApiAccessError('Give the token a name of 3 to 60 characters.');
  return name;
}

/** Days until expiry: null means the token never expires, omitted means the default. */
function parseExpiry(days: unknown): number | null {
  if (days === null) return null;
  if (days === undefined) return DEFAULT_EXPIRY_DAYS;
  if (typeof days !== 'number' || !EXPIRY_DAYS.includes(days)) throw new ApiAccessError(`Expiry must be null (no expiration) or one of ${EXPIRY_DAYS.join(', ')} days.`);
  return days;
}
const expiryFromDays = (days: number | null): string | null =>
  days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

const sqlTime = (iso: string) => iso.slice(0, 19).replace('T', ' ');

// ---- views ----

interface ClientRow { id: string; client_id: string; name: string; expires_at: string | null; disabled: number; created_by: string; created_at: string; last_used_at: string | null; last_ip: string | null }

async function listClients(db: D1Database) {
  const [{ results: clients }, { results: grants }, { results: names }] = await Promise.all([
    db.prepare('SELECT id, client_id, name, expires_at, disabled, created_by, created_at, last_used_at, last_ip FROM api_clients ORDER BY created_at DESC').all<ClientRow>(),
    db.prepare('SELECT api_client_id, newsletter_id, level FROM api_client_grants').all<{ api_client_id: string; newsletter_id: string; level: Level }>(),
    db.prepare('SELECT id, name FROM newsletters').all<{ id: string; name: string }>(),
  ]);
  const nameOf = new Map((names ?? []).map((n) => [n.id, n.name]));
  const now = Date.now();
  return (clients ?? []).map((c) => ({
    ...c,
    disabled: c.disabled === 1,
    status: c.disabled ? 'disabled' : c.expires_at && Date.parse(c.expires_at.replace(' ', 'T') + 'Z') <= now ? 'expired' : 'active',
    grants: (grants ?? [])
      .filter((g) => g.api_client_id === c.id)
      .map((g) => g.newsletter_id === ACCOUNT_SCOPE
        ? { scope: 'account', level: g.level }
        : { scope: 'newsletter', newsletter_id: g.newsletter_id, newsletter_name: nameOf.get(g.newsletter_id) ?? null, level: g.level }),
  }));
}

async function setGrants(db: D1Database, apiClientId: string, grants: GrantInput[]): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM api_client_grants WHERE api_client_id = ?').bind(apiClientId),
    ...grants.map((g) => db.prepare('INSERT INTO api_client_grants (api_client_id, newsletter_id, level) VALUES (?, ?, ?)').bind(apiClientId, g.scope, g.level)),
  ]);
}

// Everything done to API access is recorded in the logs (source "api") with the console user who did it.
const audit = (ctx: ApiAccessContext, event: string, message: string, detail: Record<string, unknown> = {}, level: 'info' | 'warn' = 'info') =>
  writeLog(ctx.db, { level, source: 'api', event, message: `${message} (by ${ctx.actor})`, detail: { by: ctx.actor, ...detail } });

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/**
 * Routes under /api/api-access. The caller has verified that the signed-in user
 * is a super admin and that mutations come from the console.
 */
export async function handleApiAccess(req: Request, path: string, ctx: ApiAccessContext): Promise<Response> {
  const m = req.method;
  const { db } = ctx;
  try {
    if (path === '/api/api-access' && m === 'GET') {
      let permission_error: string | null = null;
      if (ctx.token && ctx.account) {
        try { await cf(ctx, '/access/service_tokens?per_page=1'); } catch (e) { permission_error = (e as Error).message; }
      }
      return json({
        enabled: await apiAccessEnabled(db),
        ready: { access_configured: Boolean(ctx.aud), token_configured: Boolean(ctx.token), account_configured: Boolean(ctx.account) },
        permission_error,
        max_clients: MAX_CLIENTS,
        expiry_days: EXPIRY_DAYS,
        clients: await listClients(db),
      });
    }
    if (path === '/api/api-access' && m === 'PUT') {
      const body = await req.json<{ enabled?: unknown }>();
      if (typeof body.enabled !== 'boolean') throw new ApiAccessError('enabled must be a boolean.');
      if (body.enabled) {
        await findApp(ctx);
        await reconcilePolicy(ctx);
      }
      await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").bind(API_ENABLED_SETTING, String(body.enabled)).run();
      await audit(ctx, body.enabled ? 'access_enabled' : 'access_disabled', `API access ${body.enabled ? 'enabled' : 'disabled'}`, {}, body.enabled ? 'info' : 'warn');
      return json({ ok: true });
    }
    if (path === '/api/api-access/clients' && m === 'POST') {
      if (!await apiAccessEnabled(db)) throw new ApiAccessError('Enable API access first.', 409);
      const body = await req.json<{ name?: unknown; grants?: unknown; expires_in_days?: unknown }>();
      const name = parseName(body.name);
      await ensureNameFree(db, name);
      const grants = await parseGrants(db, body.grants);
      const days = parseExpiry(body.expires_in_days);
      const count = await db.prepare('SELECT COUNT(*) AS n FROM api_clients').first<{ n: number }>();
      if ((count?.n ?? 0) >= MAX_CLIENTS) throw new ApiAccessError(`At most ${MAX_CLIENTS} API tokens.`, 409);
      await findApp(ctx);
      const created = await cf<ServiceToken>(ctx, '/access/service_tokens', { method: 'POST', body: JSON.stringify({ name: `${TOKEN_PREFIX}${name}`, duration: days === null ? 'forever' : `${days * 24}h` }) });
      const cleanup = () => cf(ctx, `/access/service_tokens/${created.id}`, { method: 'DELETE' }).catch(() => {});
      const expires = expiryFromDays(days);
      try {
        await db.prepare('INSERT INTO api_clients (id, client_id, name, expires_at, created_by) VALUES (?, ?, ?, ?, ?)').bind(created.id, created.client_id, name, expires, ctx.actor).run();
        await setGrants(db, created.id, grants);
        await reconcilePolicy(ctx);
      } catch (error) {
        await db.prepare('DELETE FROM api_clients WHERE id = ?').bind(created.id).run().catch(() => {});
        await cleanup();
        if (/UNIQUE/i.test((error as Error).message) && /name/i.test((error as Error).message)) throw new ApiAccessError('A token with this name already exists.', 409);
        throw error;
      }
      await audit(ctx, 'token_created', `API token "${name}" created`, { name, client_id: created.client_id, grants, expires_at: expires ?? 'never' });
      return json({ ok: true, id: created.id, client_id: created.client_id, client_secret: created.client_secret, expires_at: expires }, 201);
    }
    const cm = /^\/api\/api-access\/clients\/([^/]+)(?:\/(rotate))?$/.exec(path);
    if (cm) {
      const id = decodeURIComponent(cm[1]!);
      const row = await db.prepare('SELECT id, client_id, name, expires_at, disabled FROM api_clients WHERE id = ?').bind(id).first<{ id: string; client_id: string; name: string; expires_at: string | null; disabled: number }>();
      if (!row) return json({ error: 'not found' }, 404);
      if (cm[2] === 'rotate' && m === 'POST') {
        const body = await req.json<{ expires_in_days?: unknown }>().catch(() => ({} as { expires_in_days?: unknown }));
        const requested = 'expires_in_days' in body ? parseExpiry(body.expires_in_days) : undefined;
        const rotated = await cf<ServiceToken>(ctx, `/access/service_tokens/${id}/rotate`, { method: 'POST', body: '{}' });
        if (row.expires_at && requested !== null) {
          const refreshed = await cf<ServiceToken>(ctx, `/access/service_tokens/${id}/refresh`, { method: 'POST', body: '{}' }).catch(() => null);
          const local = requested ? expiryFromDays(requested) : null;
          const expires = [local, refreshed?.expires_at ? sqlTime(refreshed.expires_at) : null].filter((v): v is string => !!v).sort()[0];
          if (expires) await db.prepare('UPDATE api_clients SET expires_at = ? WHERE id = ?').bind(expires, id).run();
        }
        await audit(ctx, 'token_rotated', `API token "${row.name}" rotated`, { name: row.name, client_id: row.client_id }, 'warn');
        return json({ ok: true, client_id: row.client_id, client_secret: rotated.client_secret });
      }
      if (m === 'PATCH') {
        const body = await req.json<{ name?: unknown; grants?: unknown; disabled?: unknown }>();
        const changes: Record<string, unknown> = {};
        if ('name' in body) { changes.name = parseName(body.name); await ensureNameFree(db, changes.name as string, id); await db.prepare('UPDATE api_clients SET name = ? WHERE id = ?').bind(changes.name, id).run(); }
        if ('grants' in body) { changes.grants = await parseGrants(db, body.grants); await setGrants(db, id, changes.grants as GrantInput[]); }
        if ('disabled' in body) {
          if (typeof body.disabled !== 'boolean') throw new ApiAccessError('disabled must be a boolean.');
          changes.disabled = body.disabled;
          await db.prepare('UPDATE api_clients SET disabled = ? WHERE id = ?').bind(body.disabled ? 1 : 0, id).run();
          await reconcilePolicy(ctx);
        }
        const verb = 'disabled' in changes ? (changes.disabled ? 'disabled' : 'enabled') : 'updated';
        await audit(ctx, verb === 'updated' ? 'token_updated' : `token_${verb}`, `API token "${row.name}" ${verb}`, { name: row.name, client_id: row.client_id, changes }, changes.disabled === true ? 'warn' : 'info');
        return json({ ok: true });
      }
      if (m === 'DELETE') {
        await db.prepare('DELETE FROM api_clients WHERE id = ?').bind(id).run();
        let warning: string | undefined;
        try { await reconcilePolicy(ctx); } catch (e) { warning = (e as Error).message; }
        try { await cf(ctx, `/access/service_tokens/${id}`, { method: 'DELETE' }); } catch (e) { warning ??= (e as Error).message; }
        await audit(ctx, 'token_revoked', `API token "${row.name}" revoked`, { name: row.name, client_id: row.client_id }, 'warn');
        return json({ ok: true, warning });
      }
    }
    return json({ error: 'not found' }, 404);
  } catch (error) {
    const refused = error instanceof ApiAccessError ? error.message : error instanceof SyntaxError ? 'The request body must be valid JSON.' : 'The operation could not be completed.';
    if (m !== 'GET') await audit(ctx, 'request_failed', `${m} ${path} failed: ${refused}`, { method: m, path }, 'warn');
    if (error instanceof ApiAccessError) return json({ error: error.message }, error.status);
    if (error instanceof SyntaxError) return json({ error: 'The request body must be valid JSON.' }, 400);
    console.error('API access management failed', error);
    return json({ error: 'The operation could not be completed.' }, 500);
  }
}
