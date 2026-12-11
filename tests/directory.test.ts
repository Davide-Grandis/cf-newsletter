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
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok' });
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
  const p = new GoogleDirectoryProvider({ clientId: 'id', clientSecret: 's', refreshToken: 'r' }, fakeFetch);
  const members = await p.expand('all@corp.test');
  assert.deepEqual(members, [
    { email: 'amy@corp.test', firstName: 'Amy', lastName: 'Lee' },
    { email: 'bob@corp.test', firstName: undefined, lastName: undefined },
  ]);
  assert.equal(calls.filter((u) => u.includes('oauth2')).length, 1);
});

test('Google provider reports unreadable lists and bad credentials', async () => {
  const denied = (async (input: string | URL | Request) => String(input).includes('oauth2')
    ? new Response(JSON.stringify({ access_token: 't' }))
    : new Response(JSON.stringify({ error: { message: 'Permission denied' } }), { status: 403 })) as typeof fetch;
  await assert.rejects(new GoogleDirectoryProvider({ clientId: 'i', clientSecret: 's', refreshToken: 'r' }, denied).expand('x@corp.test'), /Cannot read the mailing list/);
  const badAuth = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as typeof fetch;
  await assert.rejects(new GoogleDirectoryProvider({ clientId: 'i', clientSecret: 's', refreshToken: 'r' }, badAuth).expand('x@corp.test'), /rejected the stored credentials/);
});
