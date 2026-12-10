import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import consumer, { type Env as ConsumerEnv } from '../workers/consumer/src/index';
import admin, { type Env as AdminEnv } from '../workers/admin/src/index';
import { dispatch } from '../shared/dispatch';
import type { QueueMessage } from '../shared/types';

const root = resolve(process.env.PRODUCT_ROOT ?? 'product');
const schema = readFileSync(resolve(root, 'db/schema.sql'), 'utf8');

type Queued = { body: QueueMessage; delaySeconds: number };
type Mail = { to: string; subject: string; raw: string };

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const prepare = (sql: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) { return prepare(sql, values); },
    async all() { return { results: sqlite.prepare(sql).all(...params as never[]) }; },
    async first() { return sqlite.prepare(sql).get(...params as never[]) ?? null; },
    async run() { return { meta: sqlite.prepare(sql).run(...params as never[]) }; },
  });
  const db = {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) { const out = []; for (const s of statements) out.push(await s.run()); return out; },
  } as unknown as D1Database;
  for (const [key, value] of Object.entries({ BASE_DOMAIN: 'example.com', WARMUP_MIN_DAILY: '1000', WARMUP_MAX_DAILY: '1000', DAILY_CAP_FALLBACK: '1000', BATCH_SIZE: '50' })) {
    sqlite.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }
  sqlite.exec(`
    INSERT INTO newsletters (id, name, inbound_address) VALUES ('nl', 'News', 'news@example.com'), ('other', 'Other', 'other@example.com');
    INSERT INTO authors (newsletter_id, email) VALUES ('nl', 'author@example.org');
    INSERT INTO admins (email, role, capability) VALUES
      ('root@example.com', 'super_admin', 'edit'), ('editor@example.com', 'admin', 'edit'),
      ('viewer@example.com', 'admin', 'read_only'), ('elsewhere@example.com', 'admin', 'edit');
    INSERT INTO admins_newsletters (email, newsletter_id) VALUES
      ('editor@example.com', 'nl'), ('viewer@example.com', 'nl'), ('elsewhere@example.com', 'other');
  `);
  const queued: Queued[] = [];
  const mails: Mail[] = [];
  const queue = {
    async send(body: QueueMessage, options?: { delaySeconds?: number }) { queued.push({ body, delaySeconds: options?.delaySeconds ?? 0 }); },
    async sendBatch(items: Array<{ body: QueueMessage }>) { for (const item of items) queued.push({ body: item.body, delaySeconds: 0 }); },
  } as unknown as Queue<QueueMessage>;
  const consumerEnv = {
    DB: db, QUEUE: queue, ARCHIVE: {} as R2Bucket, LINK_SIGNING_KEY: 'k', ATTACHMENT_SIGNING_KEY: 'k',
    SEND_EMAIL: {
      async send(message: { to: string; raw: string }) {
        mails.push({ to: message.to, raw: message.raw, subject: /^Subject: (.*)$/m.exec(message.raw)?.[1]?.trim() ?? '' });
      },
    },
  } as unknown as ConsumerEnv;
  const adminEnv = { DB: db, QUEUE: queue } as unknown as AdminEnv;
  const row = (sql: string, ...params: unknown[]) => sqlite.prepare(sql).get(...params as never[]) as Record<string, any>;
  const call = async (method: string, path: string, user = 'root@example.com', body?: unknown, extra: Record<string, string> = {}) => {
    const res = await admin.fetch(new Request(`https://console.example.com${path}`, {
      method,
      headers: { 'cf-access-authenticated-user-email': user, origin: 'https://console.example.com', 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), adminEnv, {} as ExecutionContext);
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, any> };
  };
  // Deliver every queued message that is due (delay 0) until the queue settles.
  const drain = async (includeDelayed = false) => {
    for (let round = 0; round < 50; round++) {
      const due = queued.filter((m) => includeDelayed || m.delaySeconds === 0);
      if (!due.length) return;
      for (const m of due) queued.splice(queued.indexOf(m), 1);
      includeDelayed = false;
      await consumer.queue({ messages: due.map((m) => ({ body: m.body, ack() {}, retry() {} })) } as never, consumerEnv, {} as ExecutionContext);
    }
    throw new Error('queue did not settle');
  };
  const sweep = () => consumer.queue({ messages: [{ body: { kind: 'sweep' }, ack() {}, retry() {} }] } as never, consumerEnv, {} as ExecutionContext);
  const addSubscribers = (count: number) => {
    for (let i = 1; i <= count; i++) {
      sqlite.prepare("INSERT INTO subscribers (newsletter_id, email, first_name, status, token) VALUES ('nl', ?, 'Sub', 'active', ?)").run(`s${i}@example.net`, crypto.randomUUID());
    }
  };
  // What ingest stores for a campaign that needs approval.
  const pendingCampaign = (id = 'c1', expires = "datetime('now', '+7 days')") => sqlite.exec(`
    INSERT INTO campaigns (id, newsletter_id, subject, html, text, sent_by, status, notify_author, source_message_id, approval_state, approval_requested_at, approval_expires_at)
    VALUES ('${id}', 'nl', 'Big <news>', '<p>Hello</p>', 'Hello', 'author@example.org', 'queued', 1, '<m1@example.org>', 'pending', datetime('now'), ${expires})`);
  const subjects = (to: string) => mails.filter((m) => m.to === to).map((m) => m.subject);
  return { sqlite, db, queue, queued, mails, consumerEnv, row, call, drain, sweep, addSubscribers, pendingCampaign, subjects };
}

test('a campaign awaiting approval notifies only its author, once, and sends nothing', async () => {
  const f = fixture();
  f.addSubscribers(3);
  f.pendingCampaign();
  await f.sweep();
  assert.deepEqual(f.mails.map((m) => m.to), ['author@example.org'], 'No email goes to the administrators');
  assert.match(f.subjects('author@example.org')[0]!, /^Awaiting approval:/);
  const authorMail = f.mails.find((m) => m.to === 'author@example.org')!;
  assert.match(authorMail.raw, /In-Reply-To: <m1@example\.org>/);
  assert.match(authorMail.raw, /Content-ID: <logo>/i, 'The logo is attached');
  assert.equal(f.row('SELECT COUNT(*) AS n FROM sends').n, 0);
  await f.sweep();
  assert.equal(f.mails.length, 1, 'A second sweep sends nothing again');
  assert.ok(f.row('SELECT next_sweep_at FROM dispatch_state').next_sweep_at, 'A sweep is scheduled for the expiry');
});

test('approving releases the campaign, tells the author, sends it and later reports the statistics once', async () => {
  const f = fixture();
  f.addSubscribers(3);
  f.pendingCampaign();
  await f.sweep();
  const approved = await f.call('POST', '/api/campaigns/c1/approve', 'editor@example.com');
  assert.equal(approved.status, 200);
  assert.ok(f.queued.some((m) => m.body.kind === 'sweep'), 'The consumer is woken');
  assert.equal(f.row('SELECT status, approval_state FROM campaigns').approval_state, 'approved');
  await f.drain();
  const c = f.row('SELECT status, approval_state, total_recipients, recipients_at_start, released_at, sent_count, approval_decided_by FROM campaigns');
  assert.equal(c.approval_state, 'released');
  assert.equal(c.total_recipients, 3);
  assert.equal(c.recipients_at_start, 3);
  assert.ok(c.released_at);
  assert.equal(c.approval_decided_by, 'editor@example.com');
  assert.ok(f.subjects('author@example.org').some((s) => /^Campaign launched:/.test(s)));
  await f.drain(true);
  assert.equal(f.row('SELECT status, sent_count FROM campaigns').sent_count, 3);
  assert.equal(f.row('SELECT status FROM campaigns').status, 'done');
  assert.ok(f.row('SELECT complete_notify_at FROM campaigns').complete_notify_at, 'The statistics are due 3 hours after completion');
  assert.ok(!f.subjects('author@example.org').some((s) => /^Campaign completed:/.test(s)), 'Not before they are due');
  f.sqlite.exec("UPDATE campaigns SET complete_notify_at = datetime('now', '-1 minute')");
  await f.sweep();
  await f.sweep();
  assert.equal(f.subjects('author@example.org').filter((s) => /^Campaign completed:/.test(s)).length, 1);
});

test('an email refused at ingest tells its author why, once, and creates no campaign', async () => {
  const f = fixture();
  f.sqlite.exec(`
    INSERT INTO ingest_rejections (newsletter_id, sent_by, subject, reason, detail, source_message_id)
    VALUES ('nl', 'Author@Example.org', 'Antarctica <42>', 'attachments', 'Too many attachments (31 > 30)', '<m9@example.org>')`);
  await f.sweep();
  await f.sweep();
  assert.deepEqual(f.mails.map((m) => m.to), ['author@example.org']);
  const mail = f.mails[0]!;
  assert.match(mail.subject, /^Email not accepted: Antarctica <42>/);
  assert.match(mail.raw, /Too many attachments \(31 &gt; 30\)|Too many attachments \(31 > 30\)/);
  assert.match(mail.raw, /In-Reply-To: <m9@example\.org>/);
  assert.match(mail.raw, /Content-ID: <logo>/i, 'The logo is attached');
  assert.match(mail.raw, /<img src=3D"cid:logo"|<img src="cid:logo"/, 'The logo is referenced in the body');
  assert.ok(f.row('SELECT notified_at FROM ingest_rejections').notified_at);
  assert.equal(f.row('SELECT COUNT(*) AS n FROM campaigns').n, 0);
});

test('only one decision wins, rejecting tells the author, and a rejected campaign cannot be approved', async () => {
  const f = fixture();
  f.addSubscribers(2);
  f.pendingCampaign();
  const rejected = await f.call('POST', '/api/campaigns/c1/reject', 'root@example.com', { note: 'Wrong list' });
  assert.equal(rejected.status, 200);
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'editor@example.com')).status, 409);
  assert.equal((await f.call('POST', '/api/campaigns/c1/reject', 'editor@example.com')).status, 409);
  const c = f.row('SELECT status, approval_state, approval_note FROM campaigns');
  assert.deepEqual({ ...c }, { status: 'failed', approval_state: 'rejected', approval_note: 'Wrong list' });
  await f.drain();
  const declined = f.mails.filter((m) => /^Campaign declined:/.test(m.subject));
  assert.equal(declined.length, 1);
  assert.match(declined[0]!.raw, /Wrong list/);
  assert.equal(f.row('SELECT COUNT(*) AS n FROM sends').n, 0);
});

test('requests that do not come from the console, or from users who cannot decide, are refused', async () => {
  const f = fixture();
  f.pendingCampaign();
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'root@example.com', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'viewer@example.com')).status, 403, 'Read-only admin');
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'elsewhere@example.com')).status, 404, 'Admin of another newsletter');
  assert.equal(f.row('SELECT approval_state FROM campaigns').approval_state, 'pending');
});

test('a pending campaign expires without any email; an expired campaign cannot be approved', async () => {
  const f = fixture();
  f.pendingCampaign('c1', "datetime('now', '-1 minute')");
  await f.sweep();
  assert.deepEqual({ ...f.row('SELECT status, approval_state FROM campaigns') }, { status: 'failed', approval_state: 'expired' });
  await f.sweep();
  assert.equal(f.mails.length, 0, 'No email when a campaign expires');
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve')).status, 409);
});

test('the pending list is scoped to the newsletters the user can decide for', async () => {
  const f = fixture();
  f.pendingCampaign();
  assert.equal((await f.call('GET', '/api/approvals/pending', 'root@example.com')).body.count, 1);
  assert.equal((await f.call('GET', '/api/approvals/pending', 'editor@example.com')).body.count, 1);
  assert.equal((await f.call('GET', '/api/approvals/pending', 'viewer@example.com')).body.count, 0);
  assert.equal((await f.call('GET', '/api/approvals/pending', 'elsewhere@example.com')).body.count, 0);
});

test('only super admins can require approval for all campaigns, and author notifications are not a setting', async () => {
  const f = fixture();
  const put = (updates: Record<string, string | null>, user = 'root@example.com') => f.call('PUT', '/api/settings', user, { updates });
  assert.equal((await put({ CAMPAIGN_APPROVAL_REQUIRED: 'true' })).status, 200);
  assert.equal(f.row("SELECT value FROM settings WHERE key = 'CAMPAIGN_APPROVAL_REQUIRED'").value, 'true');
  assert.equal((await put({ CAMPAIGN_APPROVAL_REQUIRED: 'maybe' })).status, 400);
  assert.equal((await put({ AUTHOR_NOTIFICATIONS_ENABLED: 'false' })).status, 400, 'Notifications are always on');
  assert.equal((await put({ CAMPAIGN_APPROVAL_REQUIRED: 'false' }, 'editor@example.com')).status, 403);
});

test('a newsletter admin can require approval unless a super admin requires it for everyone', async () => {
  const f = fixture();
  const patch = (body: unknown, user = 'editor@example.com') => f.call('PATCH', '/api/newsletters/nl', user, body);
  const flags = () => ({ ...f.row('SELECT require_approval AS a FROM newsletters WHERE id = ?', 'nl') });
  assert.equal((await patch({ require_approval: true }, 'viewer@example.com')).status, 403, 'Read-only admin');
  assert.equal((await patch({ require_approval: 'yes' })).status, 400);
  f.sqlite.exec("DELETE FROM authors WHERE newsletter_id = 'nl'");
  assert.equal((await patch({ require_approval: true })).status, 409, 'Needs an author');
  f.sqlite.exec("INSERT INTO authors (newsletter_id, email) VALUES ('nl', 'author@example.org')");
  assert.equal((await patch({ require_approval: true })).status, 200);
  assert.deepEqual(flags(), { a: 1 });
  assert.equal((await patch({ require_approval: false })).status, 200);
  assert.deepEqual(flags(), { a: 0 });
  assert.equal((await patch({ require_approval: true })).status, 200);
  f.sqlite.exec("INSERT INTO settings (key, value) VALUES ('CAMPAIGN_APPROVAL_REQUIRED', 'true')");
  assert.equal((await patch({ require_approval: false })).status, 409, 'Locked by the global setting');
  assert.equal((await patch({ require_approval: false }, 'root@example.com')).status, 409, 'Also for super admins');
  assert.deepEqual(flags(), { a: 1 });
});

test('a campaign approved later is served after campaigns that were released before it', async () => {
  const f = fixture();
  f.addSubscribers(4);
  const insert = (id: string, created: string, released: string) => f.sqlite.prepare(
    "INSERT INTO campaigns (id, newsletter_id, subject, sent_by, status, created_at, released_at, total_recipients) VALUES (?, 'nl', ?, 'a@example.org', 'sending', ?, ?, 2)",
  ).run(id, id, created, released);
  insert('approved-late', '2026-01-01 00:00:00', '2026-03-01 00:00:00');
  insert('plain', '2026-02-01 00:00:00', '2026-02-01 00:00:00');
  f.sqlite.exec(`INSERT INTO sends (campaign_id, subscriber_id) SELECT 'approved-late', id FROM subscribers LIMIT 2;
    INSERT INTO sends (campaign_id, subscriber_id) SELECT 'plain', id FROM subscribers LIMIT 2`);
  await dispatch(f.consumerEnv, { capacity: 2, batchSize: 2, nextWindowMs: Date.now() + 1000 });
  assert.equal(f.row("SELECT COUNT(*) AS n FROM sends WHERE campaign_id = 'plain' AND batch_id IS NOT NULL").n, 2);
  assert.equal(f.row("SELECT COUNT(*) AS n FROM sends WHERE campaign_id = 'approved-late' AND batch_id IS NOT NULL").n, 0);
});

test('authors are told about campaigns created since this feature, and never about older ones', async () => {
  const f = fixture();
  f.addSubscribers(2);
  f.sqlite.exec(`INSERT INTO campaigns (id, newsletter_id, subject, html, text, sent_by, status, notify_author, total_recipients, recipients_at_start, released_at, delivery_state)
    VALUES ('n1', 'nl', 'Plain', '<p>x</p>', 'x', 'author@example.org', 'sending', 1, 2, 2, datetime('now'), 'scheduled'),
           ('n2', 'nl', 'Quiet', '<p>x</p>', 'x', 'author@example.org', 'sending', 0, 2, 2, datetime('now'), 'scheduled');
    INSERT INTO sends (campaign_id, subscriber_id) SELECT 'n1', id FROM subscribers; INSERT INTO sends (campaign_id, subscriber_id) SELECT 'n2', id FROM subscribers`);
  await f.sweep();
  assert.deepEqual(f.subjects('author@example.org'), ['Campaign launched: Plain'], 'Only the campaign created since the feature');
  await f.sweep();
  assert.equal(f.mails.length, 1, 'Nothing is sent twice');
});

test('a campaign awaiting approval shows the subscribers it would reach and no start time until it is released', async () => {
  const f = fixture();
  f.addSubscribers(3);
  f.sqlite.prepare("UPDATE subscribers SET status = 'unsubscribed' WHERE email = 's3@example.net'").run();
  f.pendingCampaign();
  const listed = async () => ((await f.call('GET', '/api/campaigns')).body.items as Array<Record<string, any>>)[0]!;
  const detail = async () => (await f.call('GET', '/api/campaigns/c1')).body.campaign as Record<string, any>;
  assert.deepEqual({ r: (await listed()).total_recipients, s: (await listed()).started_at, st: (await listed()).status }, { r: 2, s: null, st: 'pending' });
  assert.equal((await detail()).total_recipients, 2);
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve')).status, 200);
  assert.equal((await listed()).started_at, null, 'Approved but not yet released');
  await f.drain();
  const started = await listed();
  assert.equal(started.total_recipients, 2);
  assert.equal(started.started_at, f.row('SELECT released_at FROM campaigns').released_at, 'The start is the approval release');
  f.sqlite.exec("INSERT INTO campaigns (id, newsletter_id, subject, sent_by, status, approval_state) VALUES ('r1', 'nl', 'Declined', 'a@example.org', 'failed', 'rejected')");
  const all = (await f.call('GET', '/api/campaigns')).body.items as Array<Record<string, any>>;
  assert.equal(all.find((c) => c.id === 'r1')!.started_at, null, 'Never started');
});

test('every approval decision and setting change is logged with who did it', async () => {
  const f = fixture();
  f.addSubscribers(2);
  const logs = (event: string) => f.sqlite.prepare('SELECT level, message, detail FROM logs WHERE event = ?').all(event) as Array<{ level: string; message: string; detail: string }>;
  const detail = (e: { detail: string }) => JSON.parse(e.detail) as Record<string, unknown>;

  assert.equal((await f.call('PATCH', '/api/newsletters/nl', 'editor@example.com', { require_approval: true })).status, 200);
  assert.deepEqual({ ...detail(logs('approval_setting_changed')[0]!) }, { by: 'editor@example.com', from: false, to: true });
  assert.equal((await f.call('PATCH', '/api/newsletters/nl', 'editor@example.com', { require_approval: false })).status, 200);
  assert.equal(logs('approval_setting_changed').length, 2);
  assert.equal(logs('approval_setting_changed')[1]!.level, 'warn', 'Turning it off is a warning');

  assert.equal((await f.call('PUT', '/api/settings', 'root@example.com', { updates: { CAMPAIGN_APPROVAL_REQUIRED: 'true' } })).status, 200);
  assert.deepEqual({ ...detail(logs('approval_global_changed')[0]!) }, { by: 'root@example.com', from: false, to: true });
  assert.equal((await f.call('PATCH', '/api/newsletters/nl', 'editor@example.com', { require_approval: false })).status, 409);
  const refused = logs('approval_setting_refused')[0]!;
  assert.deepEqual({ by: detail(refused).by, reason: detail(refused).reason }, { by: 'editor@example.com', reason: 'required globally' });

  f.pendingCampaign();
  await f.sweep();
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'editor@example.com')).status, 200);
  assert.equal((await f.call('POST', '/api/campaigns/c1/approve', 'root@example.com')).status, 200, 'Retrying the release');
  await f.drain();
  assert.equal(logs('campaign_approved').length, 1);
  assert.equal(detail(logs('campaign_approved')[0]!).by, 'editor@example.com');
  assert.equal(logs('campaign_release_retried').length, 1);
  assert.match(logs('campaign_released')[0]!.message, /2 recipient\(s\) \(approved by editor@example\.com\)/);
  assert.ok(logs('notice_sent').some((e) => detail(e).kind === 'launched' && detail(e).to === 'author@example.org'));

  f.pendingCampaign('c2');
  assert.equal((await f.call('POST', '/api/campaigns/c2/reject', 'root@example.com', { note: 'no' })).status, 200);
  assert.equal((await f.call('POST', '/api/campaigns/c2/approve', 'editor@example.com')).status, 409);
  assert.equal(logs('campaign_rejected').length, 1);
  assert.equal(logs('approval_refused').length, 1);

  f.pendingCampaign('c3', "datetime('now', '-1 minute')");
  await f.sweep();
  assert.equal(logs('approval_expired').length, 1);
});

test('the approval preview removes tags that could redirect or embed documents', async () => {
  const f = fixture();
  f.sqlite.exec(`INSERT INTO campaigns (id, newsletter_id, subject, html, text, sent_by, status, approval_state, approval_expires_at)
    VALUES ('p1', 'nl', 'x', '<p>Hi</p><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><META HTTP-EQUIV=refresh content=1><link rel=stylesheet href=//evil.example/x.css><iframe src="https://evil.example"></iframe><form action="https://evil.example"><input name=pw></form><ifra<iframe>me src=x></ifra</iframe>me><object data=x></object><p>Bye</p>', 'Hi', 'a@example.org', 'queued', 'pending', datetime('now', '+1 day'))`);
  const html = (await f.call('GET', '/api/campaigns/p1/preview')).body.html as string;
  assert.ok(html.includes('<p>Hi</p>') && html.includes('<p>Bye</p>'), 'Content stays');
  assert.ok(!/<\s*\/?\s*(meta|base|link|iframe|frame|form|object|embed)\b/i.test(html), html);
  assert.ok(!/refresh/i.test(html));
});

test('the preview endpoint reviews the links of the campaign as stored, including the tags the preview removes', async () => {
  const f = fixture();
  f.sqlite.exec(`INSERT INTO campaigns (id, newsletter_id, subject, html, text, sent_by, status, approval_state, approval_expires_at)
    VALUES ('r1', 'nl', 'x', '<p>Hello</p><a href="https://evil.example/login">https://www.paypal.com/signin</a><form action="http://phish.example/post"></form>', 'Hello https://other.example/only-text', 'a@example.org', 'queued', 'pending', datetime('now', '+1 day'))`);
  const body = (await f.call('GET', '/api/campaigns/r1/preview')).body;
  assert.ok(!/<form/i.test(body.html), 'The preview copy has no form');
  const review = body.review as { links: Array<{ domain: string; flags: string[] }>; counts: { danger: number }; text: { onlyInText: number } };
  assert.deepEqual(review.links.map((l) => l.domain).sort(), ['evil.example', 'other.example', 'phish.example']);
  assert.ok(review.links.find((l) => l.domain === 'evil.example')!.flags.includes('text-mismatch'));
  assert.equal(review.text.onlyInText, 1);
  assert.ok(review.counts.danger >= 1);
  assert.equal((await f.call('GET', '/api/campaigns/r1/preview', 'elsewhere@example.com')).status, 404, 'Other newsletters cannot read it');
});
