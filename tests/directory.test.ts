import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DirectoryError,
  GoogleDirectoryProvider,
  applyDirectoryMembers,
  refreshInternalAudience,
  syncInternalSubscribers,
  type DirectoryProvider,
} from '../shared/directory';
import { createPendingSends } from '../shared/dispatch';
import { GoogleAuthError, GOOGLE_SCOPES, completeConnection, consumeOAuthState, createOAuthState, getAccessToken, getConnectionInfo } from '../shared/google-oauth';

const schema = readFileSync(resolve(process.env.PRODUCT_ROOT ?? 'product', 'db/schema.sql'), 'utf8');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const prepare = (sql: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) { return prepare(sql, values); },
    async all() { return { results: sqlite.prepare(sql).all(...params as never[]) }; },
    async first() { return sqlite.prepare(sql).get(...params as never[]) ?? null; },
    async run() { return { meta: sqlite.prepare(sql).run(...params as never[]) }; },
  });
  const db = { prepare } as unknown as D1Database;
  sqlite.exec(`
    INSERT INTO newsletters (id, name, inbound_address, is_internal) VALUES ('nl', 'Staff', 'staff@example.com', 1);
    INSERT INTO newsletter_directory_lists (newsletter_id, address) VALUES ('nl', 'all@corp.test');
    INSERT INTO campaigns (id, newsletter_id, subject, sent_by, status) VALUES ('c1', 'nl', 'Hi', 'a@corp.test', 'sending');
  `);
  return { sqlite, db };
}

const provider = (members: string[]): DirectoryProvider => ({
  async expand() { return members.map((email) => ({ email, firstName: email.split('@')[0] })); },
});

const subs = (sqlite: DatabaseSync) =>
  sqlite.prepare('SELECT email, status, source, verified, tracking_consent FROM subscribers ORDER BY email').all() as Array<Record<string, unknown>>;

test('sync adds members, deactivates leavers and old external subscribers, keeps suppressions', async () => {
  const { sqlite, db } = fixture();
  sqlite.exec(`
    INSERT INTO subscribers (newsletter_id, email, status, token, confirm_token) VALUES
      ('nl', 'old@outside.test', 'active', 't1', NULL),
      ('nl', 'bob@corp.test', 'active', 't2', 'pending'),
      ('nl', 'bounced@corp.test', 'bounced', 't3', NULL);
  `);
  const res = await syncInternalSubscribers(db, 'nl', provider(['bob@corp.test', 'amy@corp.test', 'bounced@corp.test']));
  assert.equal(res.members, 3);
  assert.equal(res.deactivated, 1);
  const rows = Object.fromEntries(subs(sqlite).map((r) => [r.email, r]));
  assert.equal(rows['old@outside.test']!.status, 'unsubscribed');
  assert.deepEqual([rows['amy@corp.test']!.status, rows['amy@corp.test']!.source, rows['amy@corp.test']!.tracking_consent], ['active', 'directory', 1]);
  assert.deepEqual([rows['bob@corp.test']!.status, rows['bob@corp.test']!.verified], ['active', 1]);
  assert.equal(sqlite.prepare("SELECT confirm_token FROM subscribers WHERE email = 'bob@corp.test'").get()!.confirm_token, null);
  assert.equal(rows['bounced@corp.test']!.status, 'bounced');

  await syncInternalSubscribers(db, 'nl', provider(['amy@corp.test']));
  const after = Object.fromEntries(subs(sqlite).map((r) => [r.email, r]));
  assert.equal(after['bob@corp.test']!.status, 'unsubscribed');
  assert.equal(after['amy@corp.test']!.status, 'active');
  // A returning member is reactivated.
  await syncInternalSubscribers(db, 'nl', provider(['amy@corp.test', 'bob@corp.test']));
  assert.equal(subs(sqlite).find((r) => r.email === 'bob@corp.test')!.status, 'active');
});

test('an empty expansion is refused and keeps the audience', async () => {
  const { sqlite, db } = fixture();
  await syncInternalSubscribers(db, 'nl', provider(['amy@corp.test']));
  await assert.rejects(applyDirectoryMembers(db, 'nl', []), (e: unknown) => e instanceof DirectoryError && e.code === 'empty');
  assert.equal(subs(sqlite)[0]!.status, 'active');
  sqlite.exec('DELETE FROM newsletter_directory_lists');
  await assert.rejects(syncInternalSubscribers(db, 'nl', provider(['x@corp.test'])), (e: unknown) => e instanceof DirectoryError && e.code === 'no_lists');
});

test('internal sends go only to directory members, even if stale local rows are active', async () => {
  const { sqlite, db } = fixture();
  sqlite.exec("INSERT INTO subscribers (newsletter_id, email, status, token) VALUES ('nl', 'stale@outside.test', 'active', 't')");
  await syncInternalSubscribers(db, 'nl', provider(['amy@corp.test']));
  sqlite.exec("INSERT INTO subscribers (newsletter_id, email, status, token) VALUES ('nl', 'late@outside.test', 'active', 't9')");
  assert.equal(await createPendingSends(db, 'c1', 'nl'), 1);
});

test('refresh does nothing for an external newsletter', async () => {
  const { sqlite, db } = fixture();
  sqlite.exec("UPDATE newsletters SET is_internal = 0");
  assert.equal(await refreshInternalAudience(db, {}, 'nl', provider(['amy@corp.test'])), null);
  assert.equal(subs(sqlite).length, 0);
});

test('Google provider expands nested groups, skips non-users, names members', async () => {
  const calls: string[] = [];
  const json = (body: unknown, ok = true) => new Response(JSON.stringify(body), { status: ok ? 200 : 403 });
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('groups:lookup')) return json({ name: `groups/${new URL(url).searchParams.get('groupKey.id')!.split('@')[0]}` });
    if (url.includes('groups/all/memberships')) {
      return json({ memberships: [
        { preferredMemberKey: { id: 'Amy@corp.test' }, type: 'USER' },
        { preferredMemberKey: { id: 'eng@corp.test' }, type: 'GROUP' },
        { preferredMemberKey: { id: 'svc@proj.iam' }, type: 'SERVICE_ACCOUNT' },
      ] });
    }
    if (url.includes('groups/eng/memberships')) {
      return json({ memberships: [
        { preferredMemberKey: { id: 'bob@corp.test' }, type: 'USER' },
        { preferredMemberKey: { id: 'all@corp.test' }, type: 'GROUP' },
      ] });
    }
    if (url.includes('admin/directory/v1/users')) return json({ users: [{ primaryEmail: 'amy@corp.test', name: { givenName: 'Amy', familyName: 'Lee' } }] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const p = new GoogleDirectoryProvider(async () => 'tok', fakeFetch);
  const members = await p.expand('all@corp.test');
  assert.deepEqual(members, [
    { email: 'amy@corp.test', firstName: 'Amy', lastName: 'Lee' },
    { email: 'bob@corp.test', firstName: undefined, lastName: undefined },
  ]);
  assert.ok(calls.every((u) => !u.includes('oauth2')));
});

test('Google provider reports unreadable lists', async () => {
  const denied = (async () => new Response(JSON.stringify({ error: { message: 'Permission denied' } }), { status: 403 })) as typeof fetch;
  await assert.rejects(new GoogleDirectoryProvider(async () => 'tok', denied).expand('x@corp.test'), /Cannot read the mailing list/);
});

const secrets = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_TOKEN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) };

async function withFetch<T>(handler: (body: URLSearchParams) => Response, run: (calls: URLSearchParams[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const calls: URLSearchParams[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    calls.push(body);
    return handler(body);
  }) as typeof fetch;
  try { return await run(calls); } finally { globalThis.fetch = original; }
}

const tokenJson = (extra: object, status = 200) => new Response(JSON.stringify(extra), { status });

test('connect: state is single use, tokens are stored encrypted, access token is cached then refreshed', async () => {
  const { sqlite, db } = fixture();
  const state = await createOAuthState(db, 'me@corp.test', '/newsletters/nl');
  assert.deepEqual(await consumeOAuthState(db, state), { email: 'me@corp.test', next: '/newsletters/nl' });
  assert.equal(await consumeOAuthState(db, state), null);

  await withFetch(
    (b) => b.get('grant_type') === 'authorization_code'
      ? tokenJson({ access_token: 'acc1', refresh_token: 'ref1', expires_in: 3600, scope: GOOGLE_SCOPES.join(' ') })
      : tokenJson({ access_token: 'acc2', expires_in: 3600 }),
    async (calls) => {
      await completeConnection(secrets, db, 'me@corp.test', 'code', 'https://console/cb');
      const row = sqlite.prepare('SELECT refresh_token, access_token FROM google_connection').get() as { refresh_token: string; access_token: string };
      assert.ok(!row.refresh_token.includes('ref1') && !row.access_token.includes('acc1'));
      assert.deepEqual(await getConnectionInfo(db).then((c) => [c!.connected_by, c!.status]), ['me@corp.test', 'active']);
      assert.equal(await getAccessToken(secrets, db), 'acc1');
      assert.equal(calls.length, 1);
      sqlite.exec('UPDATE google_connection SET access_token_expires_at = 0');
      assert.equal(await getAccessToken(secrets, db), 'acc2');
      assert.equal(calls[1]!.get('refresh_token'), 'ref1');
    },
  );
});

test('connect: refused without the groups permission; revoked tokens mark the connection expired', async () => {
  const { db } = fixture();
  await withFetch(() => tokenJson({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: GOOGLE_SCOPES[1] }), async () => {
    await assert.rejects(completeConnection(secrets, db, 'me@corp.test', 'code', 'https://console/cb'), /permission to read Google Groups/);
  });
  assert.equal(await getConnectionInfo(db), null);
  await assert.rejects(getAccessToken(secrets, db), (e: unknown) => e instanceof GoogleAuthError && e.code === 'not_connected');
  await assert.rejects(getAccessToken({}, db), (e: unknown) => e instanceof GoogleAuthError && e.code === 'not_configured');

  await withFetch(() => tokenJson({ access_token: 'a', refresh_token: 'r', expires_in: 0, scope: GOOGLE_SCOPES.join(' ') }), async () => {
    await completeConnection(secrets, db, 'me@corp.test', 'code', 'https://console/cb');
  });
  await withFetch(() => tokenJson({ error: 'invalid_grant' }, 400), async () => {
    await assert.rejects(getAccessToken(secrets, db), (e: unknown) => e instanceof GoogleAuthError && e.code === 'expired');
  });
  assert.equal((await getConnectionInfo(db))!.status, 'expired');
  await assert.rejects(getAccessToken(secrets, db), (e: unknown) => e instanceof GoogleAuthError && e.code === 'expired');
});

test('service account: signed RS256 assertion, token cached, preferred over OAuth', async () => {
  const { getServiceAccountToken, signAssertion } = await import('../shared/google-service-account');
  const { directoryAuth } = await import('../shared/directory');
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8)).replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`;
  const key = { client_email: 'reader@proj.iam.gserviceaccount.com', private_key: pem, private_key_id: 'kid1' };

  const jwt = await signAssertion(key, 1_700_000_000_000);
  const [h, c, sig] = jwt.split('.');
  const dec = (v: string) => Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(dec(c!)));
  assert.deepEqual([JSON.parse(new TextDecoder().decode(dec(h!))).kid, claims.iss, claims.aud, claims.exp - claims.iat], ['kid1', key.client_email, 'https://oauth2.googleapis.com/token', 3600]);
  assert.match(claims.scope, /cloud-identity\.groups\.readonly/);
  assert.equal(claims.sub, undefined);
  assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, dec(sig!), new TextEncoder().encode(`${h}.${c}`)));

  let calls = 0;
  const fakeFetch = (async (_u: unknown, init?: RequestInit) => {
    calls++;
    assert.equal(new URLSearchParams(String(init?.body)).get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    return new Response(JSON.stringify({ access_token: 'sa-token', expires_in: 3600 }));
  }) as typeof fetch;
  assert.equal(await getServiceAccountToken(key, fakeFetch), 'sa-token');
  assert.equal(await getServiceAccountToken(key, fakeFetch), 'sa-token');
  assert.equal(calls, 1);

  assert.deepEqual(directoryAuth({ ...secrets, GOOGLE_SA_KEY: JSON.stringify(key) }), { mode: 'service_account', account: key.client_email });
  assert.deepEqual(directoryAuth(secrets), { mode: 'oauth' });
  assert.equal(directoryAuth({ GOOGLE_SA_KEY: 'not json' }), null);
});
