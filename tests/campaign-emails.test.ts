import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { estimateCompletion, ESTIMATE_MAX_DAYS } from '../shared/estimate';
import { dailyCapForDay, readWarmupConfig, type WarmupState } from '../shared/warmup';
import { awaitingApprovalEmail, completedEmail, declinedEmail, startedEmail } from '../shared/campaign-emails';
import type { CampaignStats } from '../shared/campaign-stats';
import { DEFAULT_LOGO_BASE64 } from '../shared/default-logo';

const root = resolve(process.env.PRODUCT_ROOT ?? 'product');
const cfg = readWarmupConfig({ WARMUP_MIN_DAILY: '500', WARMUP_MAX_DAILY: '50000', WARMUP_DAYS: '30', DAILY_CAP_FALLBACK: '1000' });
const fresh: WarmupState = { day: null, dayStartedAt: null, dailyCap: null, dailyCapDate: null };
const base = { now: new Date('2026-12-07T10:00:00Z'), recipients: 0, ahead: 0, warmup: fresh, cfg, accountCap: 50000, sentToday: 0, inFlight: 0 };

test('a campaign that fits in the remaining budget finishes today', () => {
  const e = estimateCompletion({ ...base, recipients: 300, sentToday: 100 });
  assert.equal(e.today, true);
  assert.equal(e.completionDate, '2026-12-07');
  assert.deepEqual(e.days, [{ date: '2026-12-07', emails: 300, cap: 500 }]);
  assert.equal(e.remainingToday, 400);
});

test('a larger campaign follows the warmup ramp day by day', () => {
  const e = estimateCompletion({ ...base, recipients: 5000 });
  assert.equal(e.today, false);
  assert.equal(e.days.reduce((n, d) => n + d.emails, 0), 5000);
  assert.equal(e.days[0]!.date, '2026-12-07');
  // Warmup starts today (demand exceeds day 0), so the first day sends the day-1 cap and each next day the next one.
  assert.equal(e.days[0]!.cap, dailyCapForDay(2, cfg));
  for (let i = 1; i < e.days.length; i++) assert.ok(e.days[i]!.cap >= e.days[i - 1]!.cap, 'The cap never decreases');
  assert.equal(e.completionDate, e.days[e.days.length - 1]!.date);
});

test('campaigns ahead, the account quota and a pause all push the date out', () => {
  const alone = estimateCompletion({ ...base, recipients: 3000 });
  assert.ok(estimateCompletion({ ...base, recipients: 3000, ahead: 5000 }).completionDate! > alone.completionDate!);
  const capped = estimateCompletion({ ...base, recipients: 3000, accountCap: 400 });
  assert.ok(capped.days.every((d) => d.cap === 400));
  const paused = estimateCompletion({ ...base, recipients: 100, pausedUntilMs: Date.parse('2026-12-08T00:00:00Z') });
  assert.equal(paused.completionDate, '2026-12-08');
});

test('an empty campaign finishes immediately and an endless one reports no date', () => {
  assert.equal(estimateCompletion(base).today, true);
  const huge = estimateCompletion({ ...base, recipients: 10_000_000, accountCap: 500, cfg: { ...cfg, maxDaily: 500 } });
  assert.equal(huge.completionDate, null);
  assert.ok(huge.days.length <= ESTIMATE_MAX_DAYS + 1);
});

const stats: CampaignStats = {
  recipientsAtStart: 1000, total: 990, sent: 980, failed: 10, skipped: 10,
  bounced: { hard: 5, soft: 3, block: 1, other: 0 },
  failureReasons: [{ reason: 'E_RECIPIENT_SUPPRESSED: <b>x</b>', count: 10 }],
  trackedSends: 400, uniqueOpens: 200, uniqueClicks: 40,
  topLinks: [{ url: 'https://example.com/?a=1&b="2"', clicks: 30 }],
  unsubscribes: 2, complaints: 0, downloads: 0,
  perDay: [{ date: '2026-12-07', sent: 500 }, { date: '2026-12-08', sent: 480 }],
};
const info = { newsletterName: 'Acme <News>', subject: '<script>alert(1)</script> Launch', logoCid: 'logo', consoleUrl: 'https://console.example.com/campaigns/c1' };
const estimate = estimateCompletion({ ...base, recipients: 1000 });

test('every email is escaped, carries the logo, and has a plain-text twin', () => {
  const mails = [
    startedEmail({ ...info, recipients: 1000, estimate }),
    awaitingApprovalEmail({ ...info, recipients: 1000, estimate, expiresAt: '2026-12-14 10:00:00' }),
    declinedEmail({ ...info, decidedBy: 'root@example.com', note: '<i>no</i>' }),
    completedEmail({ ...info, stats, startedAt: '2026-12-07 10:00:00', completedAt: '2026-12-08 10:00:00', statsAt: '2026-12-08 13:00:00', trackingOn: true }),
  ];
  for (const m of mails) {
    assert.ok(!m.html.includes('<script>'), 'Author-controlled text is escaped');
    assert.ok(m.html.includes('cid:logo'));
    assert.ok(!m.html.includes('prefers-color-scheme'), 'One light layout everywhere');
    assert.ok(m.text.length > 50 && !/<\/?(p|td|table)/.test(m.text));
  }
});

test('the launch and approval emails give an estimated completion date and never show a timezone', () => {
  const started = startedEmail({ ...info, recipients: 1000, estimate });
  const awaiting = awaitingApprovalEmail({ ...info, recipients: 1000, estimate, expiresAt: '2026-12-14 10:00:00' });
  for (const m of [started, awaiting]) {
    assert.match(m.html, /estimated completion/);
    assert.match(m.text, /Estimated completion: (Today|[A-Z][a-z]{2} \d{1,2}, 20\d\d)/);
    assert.match(m.html, /target recipients/);
    assert.ok(!/UTC|ESTIMATE/.test(m.html + m.text), 'No timezone and no estimate diagram');
  }
});

test('the completion email reports delivery and, only when tracking is on, engagement', () => {
  const input = { ...info, stats, startedAt: '2026-12-07 10:00:00', completedAt: '2026-12-08 10:00:00', statsAt: '2026-12-08 13:00:00' };
  const withTracking = completedEmail({ ...input, trackingOn: true });
  assert.match(withTracking.html, /Engagement/);
  assert.match(withTracking.html, /50\.0%/, 'Unique opens over tracked recipients');
  assert.ok(!withTracking.html.includes('<b>x</b>'));
  assert.ok(withTracking.html.includes('&amp;b=&quot;2&quot;'));
  const without = completedEmail({ ...input, trackingOn: false });
  assert.ok(!/Engagement/.test(without.html));
  assert.match(without.text, /Bounces: 5 permanent, 3 temporary, 1 blocked by policy/);
  const failed = completedEmail({ ...input, trackingOn: false, stats: { ...stats, sent: 0, failed: 990 } });
  assert.match(failed.html, /could not be sent/);
});

test('the built-in notification logo is the console favicon', () => {
  assert.equal(DEFAULT_LOGO_BASE64, readFileSync(resolve(root, 'web/public/favicon.png')).toString('base64'));
});

test('the approval email has a right-aligned badge, a centred orange button and the expiry below it', () => {
  const m = awaitingApprovalEmail({ ...info, recipients: 3, estimate, expiresAt: '2026-12-15 15:57:00' });
  assert.match(m.html, /text-align:right[^>]*><span[^>]*>APPROVAL NEEDED/);
  assert.match(m.html, /Your campaign requires approval/);
  assert.match(m.html, /align="center"[^>]*>.*Review and approve.*This campaign expires on Dec 15, 2026, 15:57\./s);
  assert.ok(m.html.includes('bgcolor="#ea580c"'));
  assert.ok(m.html.indexOf('estimated completion') < m.html.indexOf('Review and approve'), 'Completion comes before the button');
  assert.ok(!/You will be told|was received|For security|Review the content|approval expires/.test(m.html + m.text));
  const noButton = awaitingApprovalEmail({ ...info, consoleUrl: undefined, recipients: 3, estimate, expiresAt: '2026-12-15 15:57:00' });
  assert.ok(!noButton.html.includes('Review and approve') && noButton.html.includes('This campaign expires on'));
});

test('the launch email shares the approval layout without a badge or a button', () => {
  const launched = startedEmail({ ...info, recipients: 3, estimate, approvedBy: 'root@example.com' });
  assert.match(launched.html, /Your campaign has been launched/);
  assert.ok(!launched.html.includes('letter-spacing:.04em'), 'No badge');
  assert.ok(!/<a href=/.test(launched.html), 'No button or link');
  assert.ok(!/final statistics|Mon|Tue|Wed|Thu|Fri|Sat|Sun/.test(launched.html + launched.text));
  assert.match(launched.html, /Approved by/);
});

test('declined emails say you may try again, with the badge on the right', () => {
  for (const note of ['Wrong list', null]) {
    const m = declinedEmail({ ...info, decidedBy: 'root@example.com', note });
    assert.match(m.html, /text-align:right[^>]*><span[^>]*>DECLINED/);
    assert.match(m.html + m.text, /You may try again\./);
    assert.ok(!/not sent to any subscriber|email the campaign again/.test(m.html + m.text));
  }
});

test('the completion email has a centred orange button and no timezone', () => {
  const m = completedEmail({ ...info, stats, startedAt: '2026-12-07 10:00:00', completedAt: '2026-12-08 10:00:00', statsAt: '2026-12-08 13:00:00', trackingOn: true });
  assert.ok(m.html.includes('bgcolor="#ea580c"') && /align="center"/.test(m.html));
  assert.match(m.html, /text-align:right[^>]*><span[^>]*>CAMPAIGN COMPLETED/);
  assert.ok(!/UTC/.test(m.html + m.text));
});

test('the launch and approval emails name the campaign and the newsletter, escaped', () => {
  for (const m of [startedEmail({ ...info, recipients: 3, estimate }), awaitingApprovalEmail({ ...info, recipients: 3, estimate, expiresAt: '2026-12-15 15:57:00' })]) {
    assert.match(m.html, /Campaign<\/td>[\s\S]*&lt;script&gt;alert\(1\)&lt;\/script&gt; Launch/);
    assert.match(m.html, /Newsletter<\/td>[\s\S]*Acme &lt;News&gt;/);
  }
});
