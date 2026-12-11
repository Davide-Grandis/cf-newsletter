// Campaign approval and the notification sweep schedule.
//
// A campaign of a newsletter that requires approval is stored with status
// 'queued' and approval_state 'pending', and has no `sends` rows, so the
// dispatcher ignores it. A console admin approves or rejects it (admin worker,
// which only records the decision and wakes the consumer). The consumer's
// sweep then releases approved campaigns (creates their sends and starts
// dispatching), expires old pending ones, and sends the notification emails.

import { createPendingSends } from './dispatch';
import type { QueueMessage } from './types';

export const APPROVAL_EXPIRY_DAYS = 7;
export const COMPLETION_NOTICE_DELAY_MS = 3 * 60 * 60_000;
// Queues accepts delays of at most 24 hours.
const MAX_DELAY_S = 86_400;
// A scheduled sweep that is this overdue is assumed lost and is replaced.
const LOST_SWEEP_MS = 10 * 60_000;

export function sqlNow(ms = Date.now()): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export function approvalExpiry(fromMs = Date.now()): string {
  return sqlNow(fromMs + APPROVAL_EXPIRY_DAYS * 86_400_000);
}

export function isSweepMessage(body: unknown): body is { kind: 'sweep'; at?: number } {
  return !!body && typeof body === 'object' && (body as { kind?: unknown }).kind === 'sweep';
}

/** Wake the consumer's sweep now (or after a delay). */
export async function requestSweep(queue: Queue<QueueMessage>, delaySeconds = 0): Promise<void> {
  await queue.send({ kind: 'sweep' }, delaySeconds > 0 ? { delaySeconds } : undefined);
}

/**
 * Schedule the sweep for `atMs`, keeping at most one scheduled message:
 * nothing is sent when a sweep is already due no later than `atMs`.
 */
export async function scheduleSweep(deps: { DB: D1Database; QUEUE: Queue<QueueMessage> }, atMs: number, now = Date.now()): Promise<number | null> {
  const at = Math.ceil(Math.max(atMs, now + 1000) / 1000) * 1000;
  const res = await deps.DB
    .prepare('UPDATE dispatch_state SET next_sweep_at = ? WHERE id = 1 AND (next_sweep_at IS NULL OR next_sweep_at > ? OR next_sweep_at < ?)')
    .bind(at, at, now - LOST_SWEEP_MS)
    .run();
  if (!res.meta?.changes) return null;
  try {
    await deps.QUEUE.send({ kind: 'sweep', at }, { delaySeconds: Math.min(MAX_DELAY_S, Math.max(1, Math.ceil((at - now) / 1000))) });
  } catch (err) {
    await deps.DB.prepare('UPDATE dispatch_state SET next_sweep_at = NULL WHERE id = 1 AND next_sweep_at = ?').bind(at).run();
    throw err;
  }
  return at;
}

/** A scheduled sweep arrived: it no longer blocks scheduling another one. */
export async function sweepReceived(db: D1Database, at: number | undefined): Promise<void> {
  if (typeof at !== 'number') return;
  await db.prepare('UPDATE dispatch_state SET next_sweep_at = NULL WHERE id = 1 AND next_sweep_at = ?').bind(at).run();
}

/** Pending campaigns past their expiry become 'expired' (and 'failed', so retention applies). */
export async function expirePending(db: D1Database, now = Date.now()): Promise<Array<{ id: string; newsletterId: string }>> {
  const due = await db
    .prepare("SELECT id, newsletter_id FROM campaigns WHERE approval_state = 'pending' AND approval_expires_at <= ?")
    .bind(sqlNow(now))
    .all<{ id: string; newsletter_id: string }>();
  const expired: Array<{ id: string; newsletterId: string }> = [];
  for (const c of due.results ?? []) {
    const res = await db
      .prepare("UPDATE campaigns SET approval_state = 'expired', status = 'failed', approval_decided_at = datetime('now') WHERE id = ? AND approval_state = 'pending'")
      .bind(c.id)
      .run();
    if (res.meta?.changes) expired.push({ id: c.id, newsletterId: c.newsletter_id });
  }
  return expired;
}

/**
 * Start sending approved campaigns: record one pending send per active,
 * confirmed subscriber of the newsletter at this moment, then let the dispatcher
 * serve them. Idempotent: re-running after a partial failure counts the rows
 * that exist. Returns the campaigns released and how many have recipients.
 */
export async function releaseApproved(db: D1Database, beforeRelease?: (newsletterId: string) => Promise<void>): Promise<{ released: Array<{ id: string; newsletterId: string; recipients: number; approvedBy: string | null }>; withRecipients: number }> {
  const { results } = await db
    .prepare("SELECT id, newsletter_id, approval_decided_by FROM campaigns WHERE approval_state = 'approved' ORDER BY approval_decided_at, id")
    .all<{ id: string; newsletter_id: string; approval_decided_by: string | null }>();
  const released: Array<{ id: string; newsletterId: string; recipients: number; approvedBy: string | null }> = [];
  let withRecipients = 0;
  for (const c of results ?? []) {
    await beforeRelease?.(c.newsletter_id);
    await createPendingSends(db, c.id, c.newsletter_id);
    const total = (await db.prepare('SELECT COUNT(*) AS n FROM sends WHERE campaign_id = ?').bind(c.id).first<{ n: number }>())?.n ?? 0;
    const res = await db
      .prepare(
        "UPDATE campaigns SET approval_state = 'released', status = CASE WHEN ?1 = 0 THEN 'done' ELSE 'sending' END, " +
          "total_recipients = ?1, recipients_at_start = ?1, released_at = datetime('now'), " +
          "completed_at = CASE WHEN ?1 = 0 THEN datetime('now') END, delivery_state = CASE WHEN ?1 > 0 THEN 'scheduled' END " +
          "WHERE id = ?2 AND approval_state = 'approved'",
      )
      .bind(total, c.id)
      .run();
    if (res.meta?.changes) {
      released.push({ id: c.id, newsletterId: c.newsletter_id, recipients: total, approvedBy: c.approval_decided_by });
      if (total > 0) withRecipients++;
    }
  }
  return { released, withRecipients };
}
