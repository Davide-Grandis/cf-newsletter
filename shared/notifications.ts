// The notification and approval sweep, run by the consumer on every queue
// invocation. D1 is the source of truth: each campaign records which notices
// are due and which were sent, so a lost or early queue message (e.g. during an
// update, when workers are replaced one after another) never loses an email.
// Queue messages only wake the sweep.

import { expirePending, releaseApproved, sqlNow } from './approval';
import { awaitingApprovalEmail, completedEmail, declinedEmail, rejectedEmail, startedEmail, type RenderedEmail } from './campaign-emails';
import { loadCampaignStats } from './campaign-stats';
import { writeLog } from './db';
import { classifySendError } from './dispatch';
import { notificationLogo } from './email-logo';
import { estimateForCampaign } from './estimate-db';
import { buildEmail, type AttachmentPart } from './mime';
import { consoleSender, trackingEnabledGlobally } from './settings';

/** A failed send is retried at this interval, for at most a day after it became due. */
const RETRY_MS = 15 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;

export interface NotifyDeps {
  db: D1Database;
  /** Settings-merged environment (BASE_DOMAIN, TRACKING_ENABLED, warmup settings...). */
  env: { BASE_DOMAIN?: string };
  send(from: string, to: string, raw: string): Promise<unknown>;
  /** The branding bucket; absent when the worker has no binding for it. */
  assets?: R2Bucket;
  /** Refresh an audience that is computed rather than stored (internal newsletters) just before an approved campaign is released. */
  refreshAudience?(newsletterId: string): Promise<void>;
  now?: Date;
}

export interface SweepResult {
  released: number;
  releasedWithRecipients: number;
  expired: number;
  sent: number;
  failed: number;
  /** When the sweep should run again (ms), or null when nothing is waiting. */
  nextWakeMs: number | null;
}

interface Row {
  id: string;
  subject: string;
  sent_by: string;
  newsletter_id: string;
  newsletter_name: string | null;
  newsletter_tracking: number | null;
  total_recipients: number;
  recipients_at_start: number | null;
  sent_count: number;
  failed_count: number;
  created_at: string;
  released_at: string | null;
  completed_at: string | null;
  source_message_id: string | null;
  approval_state: string | null;
  approval_requested_at: string | null;
  approval_expires_at: string | null;
  approval_decided_by: string | null;
  approval_note: string | null;
  attachment_count: number;
  complete_notify_at: string | null;
}

const COLUMNS =
  'c.id, c.subject, c.sent_by, c.newsletter_id, n.name AS newsletter_name, n.tracking_enabled AS newsletter_tracking, ' +
  'c.total_recipients, c.recipients_at_start, c.sent_count, c.failed_count, c.created_at, c.released_at, c.completed_at, ' +
  'c.source_message_id, c.approval_state, c.approval_requested_at, c.approval_expires_at, c.approval_decided_by, c.approval_note, ' +
  'c.attachment_count, c.complete_notify_at';
const FROM = 'FROM campaigns c LEFT JOIN newsletters n ON n.id = c.newsletter_id';

async function canOpenConsole(db: D1Database, email: string, newsletterId: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS ok FROM admins a WHERE a.email = ? AND (a.role = 'super_admin' OR EXISTS " +
        '(SELECT 1 FROM admins_newsletters an WHERE an.email = a.email AND an.newsletter_id = ?))',
    )
    .bind(email, newsletterId)
    .first<{ ok: number }>();
  return !!row;
}

export async function runSweep(deps: NotifyDeps): Promise<SweepResult> {
  const { db } = deps;
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const nowSql = sqlNow(nowMs);
  const result: SweepResult = { released: 0, releasedWithRecipients: 0, expired: 0, sent: 0, failed: 0, nextWakeMs: null };
  const wake = (ms: number | null) => {
    if (ms !== null && Number.isFinite(ms) && (result.nextWakeMs === null || ms < result.nextWakeMs)) result.nextWakeMs = ms;
  };
  const parse = (v: string) => Date.parse(`${v.replace(' ', 'T')}Z`);

  const expired = await expirePending(db, nowMs);
  result.expired = expired.length;
  for (const c of expired) {
    await writeLog(db, { level: 'warn', source: 'consumer', event: 'consumer.approval_expired', campaignId: c.id, newsletterId: c.newsletterId, message: 'Campaign expired: it was not approved in time and will not be sent' });
  }
  const rel = await releaseApproved(db, deps.refreshAudience);
  result.released = rel.released.length;
  result.releasedWithRecipients = rel.withRecipients;
  for (const c of rel.released) {
    await writeLog(db, {
      source: 'consumer', event: 'consumer.campaign_released', campaignId: c.id, newsletterId: c.newsletterId,
      message: `Approved campaign released for sending to ${c.recipients} recipient(s)` + (c.approvedBy ? ` (approved by ${c.approvedBy})` : ''),
      detail: { approvedBy: c.approvedBy, recipients: c.recipients },
    });
  }
  // A finished campaign's statistics are sent after the bounce checks had time to run.
  await db
    .prepare(
      "UPDATE campaigns SET complete_notify_at = datetime(completed_at, '+3 hours') " +
        "WHERE status = 'done' AND notify_author = 1 AND complete_notify_at IS NULL AND complete_notified_at IS NULL AND completed_at IS NOT NULL",
    )
    .run();

  const baseDomain = deps.env.BASE_DOMAIN ?? '';
  const sender = baseDomain ? consoleSender(baseDomain) : '';
  let logo: AttachmentPart | undefined;
  const getLogo = async () => (logo ??= await notificationLogo(deps.assets));
  const consoleUrl = (id: string) => (baseDomain ? `https://console.${baseDomain}/campaigns/${id}` : undefined);

  // One email; true when it is done with (sent, or failed for good).
  async function deliver(kind: string, to: string, mail: (logoCid: string) => RenderedEmail, c: Pick<Row, 'id' | 'newsletter_id'> & { notCampaign?: boolean }, since: string, headers?: Record<string, string>): Promise<'sent' | 'retry' | 'dropped'> {
    const campaignId = c.notCampaign ? undefined : c.id;
    if (!sender) return 'dropped';
    try {
      const logoPart = await getLogo();
      const m = mail(logoPart.contentId!);
      const raw = buildEmail({
        from: { name: 'Newsletter Console', email: sender }, to, subject: m.subject, messageId: `${crypto.randomUUID()}@${baseDomain}`,
        text: m.text, html: m.html, attachments: [logoPart],
        headers: { 'X-Entity-Ref-ID': c.id, 'Auto-Submitted': 'auto-generated', ...(headers ?? {}) },
      });
      await deps.send(sender, to, raw);
      result.sent++;
      await writeLog(db, { source: 'consumer', event: 'consumer.notice_sent', campaignId, newsletterId: c.newsletter_id, message: `Sent the "${kind}" email to the author ${to}`, detail: { kind, to } });
      return 'sent';
    } catch (err) {
      const action = classifySendError(err, nowMs, nowMs);
      const stale = nowMs - parse(since) > GIVE_UP_MS;
      const retryable = (action.kind === 'retry' || action.kind === 'pause') && !stale;
      result.failed++;
      await writeLog(db, {
        level: 'warn', source: 'consumer', event: 'consumer.notify_failed', campaignId, newsletterId: c.newsletter_id,
        message: `Notification to ${to} failed${retryable ? ' - retrying' : ''}: ${(err as Error).message}`,
        detail: { to, code: (action as { code?: string }).code, error: (err as Error).message },
      });
      if (retryable) {
        wake(nowMs + RETRY_MS);
        return 'retry';
      }
      return 'dropped';
    }
  }

  async function claim(id: string, column: string, extra = ''): Promise<boolean> {
    const res = await db.prepare(`UPDATE campaigns SET ${column} = ? WHERE id = ? AND ${column} IS NULL ${extra}`).bind(nowSql, id).run();
    return (res.meta?.changes ?? 0) > 0;
  }
  const unclaim = (id: string, column: string) => db.prepare(`UPDATE campaigns SET ${column} = NULL WHERE id = ?`).bind(id).run();
  const threading = (c: Pick<Row, 'source_message_id'>): Record<string, string> => {
    const mid = (c.source_message_id ?? '').replace(/[<>\s]/g, '');
    return mid ? { 'In-Reply-To': `<${mid}>`, References: `<${mid}>` } : {};
  };
  const author = (c: Row) => c.sent_by.toLowerCase();
  const authorLink = async (c: Row) => ((await canOpenConsole(db, author(c), c.newsletter_id)) ? consoleUrl(c.id) : undefined);

  // 1. Campaigns waiting for approval: tell the author, once. Approvers see them in the console.
  const pending = await db
    .prepare(`SELECT ${COLUMNS}, c.notify_author ${FROM} WHERE c.approval_state = 'pending' AND c.approval_notified_at IS NULL`)
    .all<Row & { notify_author: number }>();
  for (const c of pending.results ?? []) {
    if (!(await claim(c.id, 'approval_notified_at', "AND approval_state = 'pending'"))) continue;
    const recipients = (await db
      .prepare("SELECT COUNT(*) AS n FROM subscribers WHERE newsletter_id = ? AND status = 'active' AND confirm_token IS NULL")
      .bind(c.newsletter_id).first<{ n: number }>())?.n ?? 0;
    const estimate = await estimateForCampaign(db, deps.env, { recipients, now });
    const url = await authorLink(c);
    const out = await deliver('approval needed', author(c), (logoCid) => awaitingApprovalEmail({ newsletterName: c.newsletter_name ?? 'Newsletter', subject: c.subject, logoCid, consoleUrl: url, recipients, estimate, expiresAt: c.approval_expires_at ?? '' }), c, c.created_at, threading(c));
    if (out === 'retry') await unclaim(c.id, 'approval_notified_at');
  }

  // 2. Declined: tell the author. An expired campaign is not announced.
  const declined = await db
    .prepare(`SELECT ${COLUMNS} ${FROM} WHERE c.approval_state = 'rejected' AND c.approval_outcome_notified_at IS NULL AND c.notify_author = 1`)
    .all<Row>();
  for (const c of declined.results ?? []) {
    if (!(await claim(c.id, 'approval_outcome_notified_at'))) continue;
    const out = await deliver('declined', author(c), (logoCid) => declinedEmail({ newsletterName: c.newsletter_name ?? 'Newsletter', subject: c.subject, logoCid, decidedBy: c.approval_decided_by, note: c.approval_note }), c, c.approval_requested_at ?? c.created_at, threading(c));
    if (out === 'retry') await unclaim(c.id, 'approval_outcome_notified_at');
  }

  // 3. Sending has started: tell the author, with the estimate.
  const started = await db
    .prepare(
      `SELECT ${COLUMNS} ${FROM} WHERE c.notify_author = 1 AND c.start_notified_at IS NULL AND c.status IN ('sending','done') ` +
        "AND (c.approval_state IS NULL OR c.approval_state = 'released')",
    )
    .all<Row>();
  for (const c of started.results ?? []) {
    if (!(await claim(c.id, 'start_notified_at'))) continue;
    const recipients = c.recipients_at_start ?? c.total_recipients;
    const estimate = await estimateForCampaign(db, deps.env, { recipients: Math.max(0, c.total_recipients - c.sent_count - c.failed_count), campaignId: c.id, now });
    const out = await deliver('launched', author(c), (logoCid) => startedEmail({ newsletterName: c.newsletter_name ?? 'Newsletter', subject: c.subject, logoCid, recipients, estimate, approvedBy: c.approval_state === 'released' ? c.approval_decided_by : null }), c, c.released_at ?? c.created_at, threading(c));
    if (out === 'retry') await unclaim(c.id, 'start_notified_at');
  }

  // 4. Statistics, once the campaign finished and the bounce checks had time to run.
  const finished = await db
    .prepare(`SELECT ${COLUMNS} ${FROM} WHERE c.notify_author = 1 AND c.status = 'done' AND c.complete_notified_at IS NULL AND c.complete_notify_at IS NOT NULL`)
    .all<Row>();
  for (const c of finished.results ?? []) {
    const dueMs = parse(c.complete_notify_at!);
    if (dueMs > nowMs) {
      wake(dueMs);
      continue;
    }
    if (!(await claim(c.id, 'complete_notified_at'))) continue;
    const stats = await loadCampaignStats(db, c);
    const url = await authorLink(c);
    const out = await deliver('completed', author(c), (logoCid) => completedEmail({
      newsletterName: c.newsletter_name ?? 'Newsletter', subject: c.subject, logoCid, consoleUrl: url, stats,
      startedAt: c.released_at ?? c.created_at, completedAt: c.completed_at ?? nowSql, statsAt: nowSql,
      approvedBy: c.approval_state === 'released' ? c.approval_decided_by : null,
      trackingOn: trackingEnabledGlobally(deps.env) && c.newsletter_tracking === 1,
    }), c, c.complete_notify_at!, threading(c));
    if (out === 'retry') await unclaim(c.id, 'complete_notified_at');
  }

  // 5. Emails ingest refused (attachment limits, message size): tell the author why, once.
  const rejected = await db
    .prepare(
      'SELECT r.id, r.newsletter_id, n.name AS newsletter_name, r.sent_by, r.subject, r.reason, r.detail, r.source_message_id, r.created_at ' +
        'FROM ingest_rejections r LEFT JOIN newsletters n ON n.id = r.newsletter_id WHERE r.notified_at IS NULL',
    )
    .all<{ id: number; newsletter_id: string; newsletter_name: string | null; sent_by: string; subject: string; reason: 'attachments' | 'too_large'; detail: string; source_message_id: string | null; created_at: string }>();
  for (const r of rejected.results ?? []) {
    const res = await db.prepare('UPDATE ingest_rejections SET notified_at = ? WHERE id = ? AND notified_at IS NULL').bind(nowSql, r.id).run();
    if (!(res.meta?.changes ?? 0)) continue;
    const out = await deliver('not accepted', r.sent_by.toLowerCase(), (logoCid) => rejectedEmail({ newsletterName: r.newsletter_name ?? 'Newsletter', subject: r.subject, logoCid, reason: r.reason, detail: r.detail }),
      { id: `rejected-${r.id}`, newsletter_id: r.newsletter_id, notCampaign: true }, r.created_at, threading(r));
    if (out === 'retry') await db.prepare('UPDATE ingest_rejections SET notified_at = NULL WHERE id = ?').bind(r.id).run();
  }

  // Wake again for the next pending expiry (finished campaigns not yet due and failed sends set their own wake above).
  const nextExpiry = await db.prepare("SELECT MIN(approval_expires_at) AS at FROM campaigns WHERE approval_state = 'pending'").first<{ at: string | null }>();
  if (nextExpiry?.at) wake(parse(nextExpiry.at));
  return result;
}
