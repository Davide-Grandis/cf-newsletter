import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import admin, { type Env } from '../workers/admin/src/index';
import { resetAccessCaches } from '../workers/admin/src/access-jwt';
import { rateLimit, resetApiCaches, routeV1, v1Operations, parseSubscriber } from '../workers/admin/src/api-v1';
import { handleApiAccess, parseGrants } from '../workers/admin/src/api-access';

const root = resolve(process.env.PRODUCT_ROOT ?? 'product');
const schema = readFileSync(resolve(root, 'db/schema.sql'), 'utf8');

const teamDomain = 'myteam.cloudflareaccess.com';
const aud = 'a'.repeat(64);
const b64url = (data: Uint8Array | string) =>
  Buffer.from(typeof data === 'string' ? data : data).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) =>
  String(url) === `https://${teamDomain}/cdn-cgi/access/certs` ? Response.json({ keys: [jwk] }) : realFetch(url as never, init)) as typeof fetch;

async function token(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ aud: [aud], iss: `https://${teamDomain}`, iat: now, nbf: now, exp: now + 3600, ...claims }));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  sqlite.exec(`
    INSERT INTO settings (key, value) VALUES ('BASE_DOMAIN', 'example.com'), ('ACCESS_TEAM_DOMAIN', '${teamDomain}'), ('ACCESS_AUD', '${aud}'), ('API_ACCESS_ENABLED', 'true');
    INSERT INTO newsletters (id, name, inbound_address, slug) VALUES
      ('nl-a', 'Alpha', 'alpha@example.com', 'alpha'), ('nl-b', 'Beta', 'beta@example.com', 'beta');
    INSERT INTO admins (email, role) VALUES ('boss@example.com', 'super_admin');
    INSERT INTO api_clients (id, client_id, name, created_by) VALUES
      ('t-acc-read', 'acc-read.access', 'account reader', 'boss@example.com'),
      ('t-acc-edit', 'acc-edit.access', 'account editor', 'boss@example.com'),
      ('t-a-edit', 'a-edit.access', 'alpha editor', 'boss@example.com'),
      ('t-a-read', 'a-read.access', 'alpha reader', 'boss@example.com'),
      ('t-off', 'off.access', 'disabled', 'boss@example.com'),
      ('t-old', 'old.access', 'expired', 'boss@example.com');
    UPDATE api_clients SET disabled = 1 WHERE id = 't-off';
    UPDATE api_clients SET expires_at = '2020-01-01 00:00:00' WHERE id = 't-old';
    INSERT INTO api_client_grants (api_client_id, newsletter_id, level) VALUES
      ('t-acc-read', '*', 'read'), ('t-acc-edit', '*', 'edit'), ('t-a-edit', 'nl-a', 'edit'), ('t-a-read', 'nl-a', 'read'),
      ('t-off', '*', 'edit'), ('t-old', '*', 'edit');
  `);
  // Counts D1 round trips the way Workers does: every query is one, a whole batch() is one.
  let queries = 0;
  const prepare = (sql: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) { return prepare(sql, values); },
    async all() { queries++; return { results: sqlite.prepare(sql).all(...params as never[]) }; },
    async first() { queries++; return sqlite.prepare(sql).get(...params as never[]) ?? null; },
    async run() { queries++; return { meta: sqlite.prepare(sql).run(...params as never[]) }; },
  });
  const db = { prepare, async batch(s: Array<{ run(): Promise<unknown> }>) { const before = queries; const o = []; for (const x of s) o.push(await x.run()); queries = before + 1; return o; } } as unknown as D1Database;
  const env = { DB: db, ASSETS: { fetch: async () => new Response('spa') }, ASSETS_R2: {}, ARCHIVE: {} } as unknown as Env;
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { waits.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
  const call = async (method: string, path: string, opts: { as?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.as) headers['cf-access-jwt-assertion'] = await token({ common_name: opts.as, sub: '' });
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await admin.fetch(new Request(`https://console.example.com${path}`, { method, headers, body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined) }), env, ctx);
    await Promise.all(waits.splice(0));
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  const row = (q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p as never[]) as Record<string, any> | undefined;
  const rows = (q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p as never[]) as Array<Record<string, any>>;
  return { call, row, rows, sqlite, db, queries: () => queries };
}

beforeEach(() => { resetAccessCaches(); resetApiCaches(); });

test('requests without a valid, registered, enabled, unexpired service token are rejected', async () => {
  const f = fixture();
  assert.equal((await f.call('GET', '/api/v1/me')).status, 401, 'no token');
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'nobody.access' })).status, 401, 'unknown client');
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'off.access' })).status, 403, 'disabled');
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'old.access' })).status, 401, 'expired');
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'off.access' })).status, 403);
  const refused = f.rows("SELECT message FROM logs WHERE source = 'api' AND event = 'request_refused' ORDER BY id");
  assert.equal(refused.length, 2, 'a refused known token is logged once per reason, unknown tokens are not');
  assert.match(refused[0]!.message, /disabled \(off\.access\).*client_disabled/);
  const human = await token({ email: 'boss@example.com', common_name: 'acc-edit.access' });
  assert.equal((await f.call('GET', '/api/v1/me', { headers: { 'cf-access-jwt-assertion': human } })).status, 401, 'user identity tokens are not API tokens');
  f.sqlite.exec("UPDATE settings SET value = 'false' WHERE key = 'API_ACCESS_ENABLED'");
  const off = await f.call('GET', '/api/v1/me', { as: 'acc-edit.access' });
  assert.equal(off.status, 403);
  assert.equal(off.json.error.code, 'api_disabled');
});

test('verification fails closed when the console has no recorded Access configuration', async () => {
  const f = fixture();
  f.sqlite.exec("DELETE FROM settings WHERE key IN ('ACCESS_TEAM_DOMAIN','ACCESS_AUD')");
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'acc-edit.access' })).status, 401);
});

test('service tokens never reach the console API, and the console identity never reaches /api/v1', async () => {
  const f = fixture();
  assert.equal((await f.call('GET', '/api/newsletters', { as: 'acc-edit.access' })).status, 401);
  assert.equal((await f.call('GET', '/api/settings', { as: 'acc-edit.access' })).status, 401);
  assert.equal((await f.call('GET', '/api/v1/newsletters', { headers: { 'cf-access-authenticated-user-email': 'boss@example.com' } })).status, 401);
});

test('only the documented allow-list is reachable with a token', async () => {
  const f = fixture();
  for (const path of ['/api/v1/settings', '/api/v1/updates', '/api/v1/admins', '/api/v1/api-access', '/api/v1/campaigns', '/api/v1/newsletters/nl-a/admins', '/api/v1/newsletters/nl-a/campaigns']) {
    assert.equal((await f.call('GET', path, { as: 'acc-edit.access' })).status, 404, path);
  }
  assert.equal((await f.call('PUT', '/api/v1/newsletters', { as: 'acc-edit.access', body: {} })).status, 405);
  assert.equal((await f.call('GET', '/api/v1/me', { as: 'acc-edit.access' })).json.grants[0].scope, 'account');
});

test('account-level read lists and reads every newsletter but never changes anything', async () => {
  const f = fixture();
  const list = await f.call('GET', '/api/v1/newsletters', { as: 'acc-read.access' });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 2);
  assert.equal(list.json.items[0].enabled, true, 'booleans, not 0/1');
  assert.ok('next_cursor' in list.json);
  assert.equal((await f.call('GET', '/api/v1/newsletters/nl-b', { as: 'acc-read.access' })).json.name, 'Beta');
  assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-b', { as: 'acc-read.access', body: { name: 'Hacked' } })).status, 403);
  assert.equal((await f.call('POST', '/api/v1/newsletters/nl-b/authors', { as: 'acc-read.access', body: { email: 'x@example.com' } })).status, 403);
  assert.equal((await f.call('POST', '/api/v1/newsletters', { as: 'acc-read.access', body: { name: 'New one', inbound_address: 'n@example.com' } })).status, 403);
  assert.equal(f.row("SELECT name FROM newsletters WHERE id = 'nl-b'")!.name, 'Beta');
});

test('a newsletter-level token sees and edits only its newsletters and cannot create or delete newsletters', async () => {
  const f = fixture();
  const list = await f.call('GET', '/api/v1/newsletters', { as: 'a-edit.access' });
  assert.deepEqual(list.json.items.map((n: { id: string }) => n.id), ['nl-a']);
  assert.equal((await f.call('GET', '/api/v1/newsletters/nl-b', { as: 'a-edit.access' })).status, 404);
  assert.equal((await f.call('GET', '/api/v1/newsletters/nl-b/subscribers', { as: 'a-edit.access' })).status, 404);
  assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'a-edit.access', body: { from_name: 'Alpha Team', tracking_enabled: false } })).status, 200);
  assert.equal(f.row("SELECT from_name FROM newsletters WHERE id = 'nl-a'")!.from_name, 'Alpha Team');
  assert.equal((await f.call('POST', '/api/v1/newsletters', { as: 'a-edit.access', body: { name: 'Gamma', inbound_address: 'g@example.com' } })).status, 403);
  assert.equal((await f.call('DELETE', '/api/v1/newsletters/nl-a?confirm=nl-a', { as: 'a-edit.access' })).status, 403);
  assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'a-read.access', body: { name: 'Nope' } })).status, 403);
  assert.equal((await f.call('GET', '/api/v1/newsletters/nl-a', { as: 'a-read.access' })).status, 200);
});

test('account-level edit creates and deletes newsletters, deletion requires confirmation and is audited', async () => {
  const f = fixture();
  const created = await f.call('POST', '/api/v1/newsletters', { as: 'acc-edit.access', body: { name: 'Gamma news', inbound_address: 'gamma@example.com' } });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id as string;
  assert.equal(f.rows('SELECT * FROM admins_newsletters').length, 0, 'tokens are never recorded as newsletter admins');
  assert.equal((await f.call('POST', `/api/v1/newsletters/${id}/authors`, { as: 'acc-edit.access', body: { email: 'Writer@Example.com', name: 'W' } })).status, 201);
  assert.equal((await f.call('DELETE', `/api/v1/newsletters/${id}`, { as: 'acc-edit.access' })).json.error.code, 'confirmation_required');
  assert.equal((await f.call('DELETE', `/api/v1/newsletters/${id}?confirm=wrong`, { as: 'acc-edit.access' })).status, 400);
  assert.equal(f.rows('SELECT 1 FROM newsletters WHERE id = ?', id).length, 1);
  f.sqlite.prepare("INSERT INTO api_client_grants (api_client_id, newsletter_id, level) VALUES ('t-a-read', ?, 'read')").run(id);
  assert.equal((await f.call('DELETE', `/api/v1/newsletters/${id}?confirm=${id}`, { as: 'acc-edit.access' })).status, 200);
  assert.equal(f.rows('SELECT 1 FROM newsletters WHERE id = ?', id).length, 0);
  assert.equal(f.rows('SELECT 1 FROM api_client_grants WHERE newsletter_id = ?', id).length, 0, 'grants for a deleted newsletter are removed');
  const log = f.rows("SELECT message FROM logs WHERE source = 'api' AND message LIKE '%DELETE%'");
  assert.equal(log.length, 3, 'refused and accepted deletions are all logged');
  assert.match(log[0]!.message, /account editor/);
});

test('errors use one JSON shape and bad JSON is a 400', async () => {
  const f = fixture();
  const missing = await f.call('GET', '/api/v1/newsletters/nope', { as: 'acc-read.access' });
  assert.deepEqual(missing.json, { error: { code: 'not_found', message: 'Newsletter not found.' } });
  const bad = await f.call('POST', '/api/v1/newsletters/nl-a/subscribers', { as: 'acc-edit.access', raw: '{nope' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'invalid_json');
  const invalid = await f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'acc-edit.access', body: { reply_to_author: 'yes' } });
  assert.equal(invalid.status, 400);
  assert.equal(typeof invalid.json.error.message, 'string');
});

test('subscribers: create, upsert without resurrecting unsubscribed people, bulk, lookup and delete', async () => {
  const f = fixture();
  const base = '/api/v1/newsletters/nl-a/subscribers';
  const created = await f.call('POST', base, { as: 'a-edit.access', body: { email: ' Jane@Example.com ', first_name: 'Jane', tracking_consent: true } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.email, 'jane@example.com');
  assert.equal(created.json.tracking_consent, true);
  assert.equal(created.json.status, 'active');
  assert.equal((await f.call('POST', base, { as: 'a-edit.access', body: { email: 'x@example.com' } })).status, 400, 'first_name needed to create');
  assert.equal((await f.call('PUT', `${base}/by-email/jane%40example.com`, { as: 'a-edit.access', body: { status: 'unsubscribed' } })).json.status, 'unsubscribed');
  const again = await f.call('PUT', `${base}/by-email/Jane@Example.com`, { as: 'a-edit.access', body: { first_name: 'Janet' } });
  assert.equal(again.status, 200);
  assert.equal(again.json.first_name, 'Janet');
  assert.equal(again.json.status, 'unsubscribed', 'a sync never resubscribes someone who opted out');
  assert.equal((await f.call('PUT', `${base}/by-email/jane%40example.com`, { as: 'a-edit.access', body: { email: 'other@example.com' } })).status, 400);
  assert.equal((await f.call('PUT', `${base}/by-email/jane%40example.com`, { as: 'a-edit.access', body: { status: 'bounced' } })).status, 400);
  assert.equal((await f.call('PUT', `${base}/by-email/jane%40example.com`, { as: 'a-edit.access', body: { status: 'active' } })).json.status, 'active');

  const bulk = await f.call('POST', `${base}/bulk`, {
    as: 'a-edit.access',
    body: { subscribers: [
      { email: 'a@example.com', first_name: 'A' }, { email: 'jane@example.com', first_name: 'Janet' },
      { email: 'jane@example.com', first_name: 'Dup' }, { email: 'not-an-email', first_name: 'X' }, { email: 'b@example.com' },
      { email: 'c@example.com', first_name: 'C', last_name: 'Cee', verified: true },
    ] },
  });
  assert.equal(bulk.status, 200, bulk.text);
  assert.deepEqual([bulk.json.created, bulk.json.updated, bulk.json.unchanged], [2, 0, 1]);
  assert.deepEqual(bulk.json.failed.map((x: { index: number }) => x.index), [2, 3, 4]);
  assert.equal((await f.call('POST', `${base}/bulk`, { as: 'a-edit.access', body: { subscribers: [] } })).status, 400);
  assert.equal((await f.call('POST', `${base}/bulk`, { as: 'a-edit.access', body: { subscribers: Array.from({ length: 501 }, (_, i) => ({ email: `u${i}@example.com`, first_name: 'U' })) } })).status, 400);

  const list = await f.call('GET', `${base}?status=active&limit=2`, { as: 'a-read.access' });
  assert.equal(list.json.total, 3);
  assert.equal(list.json.items.length, 2);
  assert.equal(list.json.next_cursor, 2);
  const one = await f.call('GET', `${base}/by-email/c%40example.com`, { as: 'a-read.access' });
  assert.equal(one.json.verified, true);
  assert.equal((await f.call('GET', `${base}/${one.json.id}`, { as: 'a-read.access' })).json.email, 'c@example.com');
  assert.equal((await f.call('PATCH', `${base}/${one.json.id}`, { as: 'a-edit.access', body: { status: 'nonsense' } })).status, 400);
  assert.equal((await f.call('DELETE', `${base}/by-email/c%40example.com`, { as: 'a-edit.access' })).status, 200);
  assert.equal((await f.call('DELETE', `${base}/by-email/c%40example.com`, { as: 'a-edit.access' })).status, 404);
  assert.equal((await f.call('POST', `${base}`, { as: 'a-read.access', body: { email: 'q@example.com', first_name: 'Q' } })).status, 403);
  assert.equal((await f.call('GET', '/api/v1/newsletters/nl-b/subscribers/by-email/jane%40example.com', { as: 'a-edit.access' })).status, 404);
  const csv = await f.call('GET', `${base}/export`, { as: 'a-read.access' });
  assert.equal(csv.status, 200);
  assert.match(csv.text, /^Newsletter,Email,/);
});

test('authors: list, upsert, get, patch, delete and import', async () => {
  const f = fixture();
  const base = '/api/v1/newsletters/nl-a/authors';
  assert.equal((await f.call('PUT', `${base}/Writer%40Example.com`, { as: 'a-edit.access', body: { name: 'Writer' } })).status, 201);
  assert.equal((await f.call('PUT', `${base}/writer%40example.com`, { as: 'a-edit.access', body: { name: 'Writer Two' } })).status, 200);
  assert.equal((await f.call('GET', `${base}/writer%40example.com`, { as: 'a-read.access' })).json.name, 'Writer Two');
  assert.equal((await f.call('PUT', `${base}/bad`, { as: 'a-edit.access', body: {} })).status, 400);
  assert.equal((await f.call('PATCH', `${base}/ghost%40example.com`, { as: 'a-edit.access', body: { name: 'x' } })).status, 404);
  assert.equal((await f.call('POST', `${base}/import`, { as: 'a-edit.access', raw: 'email,name\nnew@example.com,New\n' })).json.added, 1);
  assert.equal((await f.call('GET', base, { as: 'a-read.access' })).json.items.length, 2);
  assert.equal((await f.call('DELETE', `${base}/writer%40example.com`, { as: 'a-edit.access' })).status, 200);
});

test('rate limiting, route table and input parsing', () => {
  for (let i = 0; i < 3; i++) assert.equal(rateLimit('c', 1000, 3), 0);
  assert.ok(rateLimit('c', 2000, 3) > 0);
  assert.equal(rateLimit('c', 62_000, 3), 0, 'a new window starts after a minute');
  assert.equal(routeV1('GET', '/nothing'), null);
  assert.equal(routeV1('PUT', '/newsletters'), 'method');
  assert.ok(v1Operations().length > 20);
  assert.ok('error' in parseSubscriber({ email: 'a@b.co', tracking_consent: 'yes' }));
  assert.ok('error' in parseSubscriber(null));
});

test('managing API access: grants validation, one-time secret, managed policy and revocation', async () => {
  const f = fixture();
  assert.deepEqual(await parseGrants(f.db, [{ scope: 'account', level: 'read' }, { scope: 'newsletter', newsletter_id: 'nl-a', level: 'read' }, { scope: 'newsletter', newsletter_id: 'nl-b', level: 'edit' }]),
    [{ scope: '*', level: 'read' }, { scope: 'nl-b', level: 'edit' }], 'redundant grants are dropped');
  await assert.rejects(parseGrants(f.db, []), /at least one/);
  await assert.rejects(parseGrants(f.db, [{ scope: 'newsletter', newsletter_id: 'ghost', level: 'read' }]), /does not exist/);
  await assert.rejects(parseGrants(f.db, [{ scope: 'account', level: 'admin' }]), /level/);

  const policies: Array<Record<string, any>> = [{ id: 'p-human', name: 'Humans', precedence: 1 }];
  const calls: string[] = [];
  const durations: string[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const path = (u.pathname + u.search).replace(/^\/client\/v4\/accounts\/[a-f0-9]{32}/, '');
    const method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (path.startsWith('/access/apps?')) return ok([{ id: 'app-1', aud }]);
    if (path === '/access/apps/app-1/policies' && method === 'GET') return ok(policies);
    if (path === '/access/apps/app-1/policies' && method === 'POST') { policies.push({ id: 'p-api', ...JSON.parse(String(init.body)) }); return ok({}); }
    if (path === '/access/apps/app-1/policies/p-api' && method === 'PUT') { Object.assign(policies.find((p) => p.id === 'p-api')!, JSON.parse(String(init.body))); return ok({}); }
    if (path === '/access/apps/app-1/policies/p-api' && method === 'DELETE') { policies.splice(policies.findIndex((p) => p.id === 'p-api'), 1); return ok({}); }
    if (path === '/access/service_tokens' && method === 'POST') durations.push(JSON.parse(String(init.body)).duration);
    if (path === '/access/service_tokens' && method === 'POST') { const n = durations.length; return ok({ id: `svc-${n}`, client_id: `new${n}.access`, client_secret: 'shh', ...(durations[n - 1] === 'forever' ? {} : { expires_at: '2099-01-01T00:00:00Z' }) }); }
    if (path === '/access/service_tokens/svc-1' && method === 'DELETE') return ok({});
    if (path === '/access/service_tokens?per_page=1') return ok([]);
    return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }, { status: 500 });
  }) as unknown as typeof fetch;
  const ctx = { db: f.db, token: 't', account: 'a'.repeat(32), aud, actor: 'boss@example.com', fetcher };
  const send = (method: string, path: string, body?: unknown) =>
    handleApiAccess(new Request(`https://console.example.com${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }), path, ctx);

  const status = await (await send('GET', '/api/api-access')).json() as any;
  assert.equal(status.enabled, true);
  assert.equal(status.clients.length, 6);

  f.sqlite.exec("UPDATE settings SET value = 'false' WHERE key = 'API_ACCESS_ENABLED'");
  assert.equal((await send('POST', '/api/api-access/clients', { name: 'CRM sync', grants: [{ scope: 'account', level: 'read' }] })).status, 409, 'enable first');
  assert.equal((await send('PUT', '/api/api-access', { enabled: true })).status, 200);
  assert.equal(policies.find((p) => p.id === 'p-api')?.decision, 'non_identity');

  const created = await send('POST', '/api/api-access/clients', { name: 'CRM sync', expires_in_days: 90, grants: [{ scope: 'newsletter', newsletter_id: 'nl-a', level: 'edit' }] });
  assert.equal(created.status, 201);
  const secret = await created.json() as any;
  assert.equal(secret.client_secret, 'shh');
  assert.deepEqual(durations, ['2160h'], '90 days is sent to Cloudflare as hours');
  assert.equal((await send('POST', '/api/api-access/clients', { name: 'Forever', expires_in_days: null, grants: [{ scope: 'account', level: 'read' }] })).status, 201);
  assert.equal(durations[1], 'forever');
  assert.equal(f.row("SELECT expires_at FROM api_clients WHERE id = 'svc-2' AND name = 'Forever'")?.expires_at ?? null, null);
  assert.equal((await send('POST', '/api/api-access/clients', { name: 'Bad expiry', expires_in_days: 7, grants: [{ scope: 'account', level: 'read' }] })).status, 400);
  assert.equal(JSON.stringify(f.rows('SELECT * FROM api_clients')), JSON.stringify(f.rows('SELECT * FROM api_clients')).replace('shh', ''), 'sanity');
  assert.ok(!JSON.stringify(f.rows('SELECT * FROM api_clients')).includes('shh'), 'the secret is never stored');
  const policy = policies.find((p) => p.id === 'p-api')!;
  assert.ok(policy.include.some((r: any) => r.service_token.token_id === 'svc-1'));
  assert.ok(!policy.include.some((r: any) => r.service_token.token_id === 't-off' || r.service_token.token_id === 't-old'), 'disabled and expired tokens are not in the policy');
  assert.equal(policy.precedence, 2, 'placed after the human policies');
  assert.equal(policies[0]!.name, 'Humans');

  const listed = await (await send('GET', '/api/api-access')).json() as any;
  assert.ok(!JSON.stringify(listed).includes('shh'));
  assert.equal(listed.clients.find((c: any) => c.id === 'svc-1').grants[0].newsletter_name, 'Alpha');

  assert.equal((await send('PATCH', '/api/api-access/clients/svc-1', { disabled: true })).status, 200);
  assert.ok(!policies.find((p) => p.id === 'p-api')!.include.some((r: any) => r.service_token.token_id === 'svc-1'));
  assert.equal((await send('DELETE', '/api/api-access/clients/svc-1')).status, 200);
  assert.equal(f.rows("SELECT 1 FROM api_clients WHERE id = 'svc-1'").length, 0);
  assert.ok(calls.includes('DELETE /access/service_tokens/svc-1'));
  assert.equal((await send('POST', '/api/api-access/clients', { name: 'account READER', grants: [{ scope: 'account', level: 'read' }] })).status, 409, 'names are unique, ignoring case');
  assert.equal((await send('PATCH', '/api/api-access/clients/t-a-edit', { name: 'ALPHA reader' })).status, 409);
  assert.equal((await send('PATCH', '/api/api-access/clients/t-a-edit', { name: 'Alpha editor' })).status, 200, 'keeping its own name is fine');
  assert.equal((await send('DELETE', '/api/api-access/clients/ghost')).status, 404);
  const events = f.rows("SELECT event, message, detail FROM logs WHERE source = 'api' ORDER BY id");
  const names = events.map((e) => e.event);
  for (const expected of ['request_failed', 'access_enabled', 'token_created', 'token_disabled', 'token_revoked']) assert.ok(names.includes(expected), expected);
  assert.ok(events.every((e) => e.message.endsWith('(by boss@example.com)') && JSON.parse(e.detail).by === 'boss@example.com'), 'every entry names the user');
  assert.deepEqual(JSON.parse(events.find((e) => e.event === 'token_disabled')!.detail).changes, { disabled: true });
  assert.ok(!JSON.stringify(events).includes('shh'), 'secrets are never logged');
  assert.equal((await send('POST', '/api/api-access/clients', { name: 'x', grants: [{ scope: 'account', level: 'read' }] })).status, 400, 'name too short');
});

test('migration 0017 renames existing duplicate token names, then enforces uniqueness', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(resolve(root, 'db/updates/0016_api_clients.sql'), 'utf8'));
  sqlite.exec("INSERT INTO api_clients (id, client_id, name, created_by) VALUES ('1', 'aaaaaaaa11.access', 'CRM', 'x'), ('2', 'bbbbbbbb22.access', 'crm', 'x'), ('3', 'cccccccc33.access', 'Other', 'x')");
  sqlite.exec(readFileSync(resolve(root, 'db/updates/0017_api_client_unique_name.sql'), 'utf8'));
  const names = (sqlite.prepare('SELECT name FROM api_clients ORDER BY id').all() as Array<{ name: string }>).map((r) => r.name);
  assert.deepEqual(names, ['CRM', 'crm (bbbbbbbb)', 'Other']);
  assert.throws(() => sqlite.exec("INSERT INTO api_clients (id, client_id, name, created_by) VALUES ('4', 'd.access', 'OTHER', 'x')"), /UNIQUE/);
  sqlite.exec(readFileSync(resolve(root, 'db/updates/0017_api_client_unique_name.sql'), 'utf8'));
});

const csv = (header: string, count: number, line: (i: number) => string) => [header, ...Array.from({ length: count }, (_, i) => line(i))].join('\n');
const fill = (f: ReturnType<typeof fixture>, nid: string, count: number) => f.sqlite.exec(
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ` +
  `INSERT INTO subscribers (newsletter_id, email, first_name, token) SELECT '${nid}', 'u' || i || '@example.com', 'U' || i, 't' || i FROM n`);

test('large imports stay far below the 1000 queries a Worker may make', async () => {
  const f = fixture();
  const before = f.queries();
  const res = await f.call('POST', '/api/v1/newsletters/nl-a/subscribers/import', { as: 'a-edit.access', raw: csv('email,first name', 3000, (i) => `p${i}@example.com,P${i}`) });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.added, 3000);
  assert.equal(f.row("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = 'nl-a'")!.n, 3000);
  assert.ok(f.queries() - before < 60, `${f.queries() - before} queries`);
  const again = await f.call('POST', '/api/v1/newsletters/nl-a/subscribers/import', { as: 'a-edit.access', raw: csv('email,first name', 3000, (i) => `P${i}@EXAMPLE.com,P${i}`) });
  assert.equal(again.json.duplicated, 3000, 'case-insensitive duplicates are still skipped');
  const authors = await f.call('POST', '/api/v1/newsletters/nl-a/authors/import', { as: 'a-edit.access', raw: csv('email,name', 1500, (i) => `a${i}@example.com,A${i}`) });
  assert.equal(authors.json.added, 1500);
  assert.equal(f.row("SELECT COUNT(*) AS n FROM authors WHERE newsletter_id = 'nl-a'")!.n, 1500);
  const tooMany = await f.call('POST', '/api/v1/newsletters/nl-a/subscribers/import', { as: 'a-edit.access', raw: csv('email,first name', 50_001, (i) => `x${i}@example.com,X`) });
  assert.equal(tooMany.status, 413);
  assert.match(tooMany.json.error.message, /50000 per import/);
});

test('exports stream in pages and never hold the whole list in one query', async () => {
  const f = fixture();
  fill(f, 'nl-b', 10);
  const beforeSmall = f.queries();
  await f.call('GET', '/api/v1/newsletters/nl-b/subscribers/export', { as: 'acc-read.access' });
  const small = f.queries() - beforeSmall;
  fill(f, 'nl-a', 4500);
  const before = f.queries();
  const res = await f.call('GET', '/api/v1/newsletters/nl-a/subscribers/export', { as: 'acc-read.access' });
  assert.equal(res.status, 200);
  const lines = res.text.trimEnd().split('\r\n');
  assert.equal(lines.length, 4501);
  assert.equal(new Set(lines.slice(1).map((l) => l.split(',')[1])).size, 4500, 'every subscriber exactly once');
  assert.ok(f.queries() - before - small <= 3, `${f.queries() - before} queries for 4500 rows vs ${small} for 10`);
  const filtered = await f.call('GET', '/api/v1/newsletters/nl-a/subscribers/export?status=unsubscribed', { as: 'a-read.access' });
  assert.equal(filtered.text.trimEnd().split('\r\n').length, 1, 'filters still apply');
});

test('deleting a newsletter with a very large list is done in slices, and never touches one that has campaigns', async () => {
  const f = fixture();
  fill(f, 'nl-b', 12_000);
  f.sqlite.exec("INSERT INTO campaigns (id, newsletter_id, subject, sent_by) VALUES ('c1', 'nl-a', 'Hi', 'a@example.com')");
  fill(f, 'nl-a', 50);
  assert.equal((await f.call('DELETE', '/api/v1/newsletters/nl-a?confirm=nl-a', { as: 'acc-edit.access' })).status, 409);
  assert.equal(f.row("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = 'nl-a'")!.n, 50, 'nothing is removed when the delete is refused');
  const before = f.queries();
  assert.equal((await f.call('DELETE', '/api/v1/newsletters/nl-b?confirm=nl-b', { as: 'acc-edit.access' })).status, 200);
  assert.equal(f.row("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = 'nl-b'")!.n, 0);
  assert.equal(f.rows("SELECT 1 FROM newsletters WHERE id = 'nl-b'").length, 0);
  assert.ok(f.queries() - before < 30, `${f.queries() - before} queries`);
});

test('a newsletter cannot be updated while one of its campaigns is being ingested', async () => {
  const f = fixture();
  const patch = () => f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'acc-edit.access', body: { from_name: 'Team' } });
  const campaign = (extra: string) => f.sqlite.exec(`DELETE FROM campaigns; INSERT INTO campaigns (id, newsletter_id, subject, sent_by, ${extra.split('|')[0]}) VALUES ('c1', 'nl-a', 'Hi', 'a@example.com', ${extra.split('|')[1]})`);
  campaign("status, released_at, created_at|'sending', NULL, datetime('now')");
  const blocked = await patch();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error.code, 'campaign_ingestion_in_progress');
  assert.equal(blocked.headers.get('retry-after'), '30');
  assert.equal(f.row("SELECT from_name FROM newsletters WHERE id = 'nl-a'")!.from_name, null, 'nothing was changed');
  assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-b', { as: 'acc-edit.access', body: { from_name: 'Other' } })).status, 200, 'other newsletters are not affected');
  campaign("status, released_at, created_at|'sending', datetime('now'), datetime('now')");
  const sending = await patch();
  assert.equal(sending.status, 409, 'once released, the campaign is being delivered');
  assert.equal(sending.json.error.code, 'campaign_sending_in_progress');
  assert.equal(sending.headers.get('retry-after'), null);
  for (const body of [{ name: 'Alpha news' }, { reply_to_address: 'reply@example.com' }, { allow_public_signup: true }, { require_approval: false }, { inbound_address: 'alpha2@example.com' }]) {
    assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'acc-edit.access', body })).status, 200, `${Object.keys(body)[0]} can change while sending`);
  }
  for (const body of [{ from_address: 'a@example.com' }, { footer_html: '<p>x</p>' }, { footer_text: 'x' }, { footer_incoming: true }, { mail_merge_enabled: true }, { mail_merge_html: '<p>x</p>' }, { tracking_enabled: false }]) {
    assert.equal((await f.call('PATCH', '/api/v1/newsletters/nl-a', { as: 'acc-edit.access', body })).status, 409, `${Object.keys(body)[0]} is held while sending`);
  }
  campaign("status, released_at, created_at, delivery_state|'sending', datetime('now'), datetime('now'), 'paused'");
  assert.equal((await patch()).status, 200, 'a paused campaign does not block fixing the sender');
  campaign("status, released_at, created_at|'done', datetime('now'), datetime('now')");
  assert.equal((await patch()).status, 200, 'finished campaigns never block');
  campaign("status, released_at, created_at|'sending', NULL, datetime('now', '-20 minutes')");
  assert.equal((await patch()).status, 200, 'an ingest that crashed long ago does not block forever');
  campaign("status, approval_state, approval_decided_at|'queued', 'approved', datetime('now')");
  assert.equal((await patch()).status, 409, 'an approved campaign is still being turned into sends');
  campaign("status, approval_state, approval_decided_at|'queued', 'pending', NULL");
  assert.equal((await patch()).status, 200, 'a campaign waiting for approval is fully ingested');
  assert.equal((await f.call('PATCH', '/api/v1/newsletters/nope', { as: 'acc-edit.access', body: { from_name: 'x' } })).status, 404);
});

test('request bodies and page sizes are bounded', async () => {
  const f = fixture();
  const big = await f.call('POST', '/api/v1/newsletters/nl-a/subscribers/bulk', { as: 'a-edit.access', raw: 'x'.repeat(6 * 1024 * 1024) });
  assert.equal(big.status, 413);
  f.sqlite.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150) INSERT INTO newsletters (id, name, inbound_address, slug) SELECT 'x' || i, 'News ' || i, 'n' || i || '@example.com', 's' || i FROM n");
  const page = await f.call('GET', '/api/v1/newsletters?limit=1000', { as: 'acc-read.access' });
  assert.equal(page.json.items.length, 100);
  assert.equal(page.json.next_cursor, 100);
});
