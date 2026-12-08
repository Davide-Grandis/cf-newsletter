// Loads the inputs of shared/estimate.ts from D1 and settings.

import { countSentSince, loadWarmupState } from './db';
import { estimateCompletion, NOTIFICATION_RESERVE, type Estimate } from './estimate';
import { notificationsEnabledGlobally } from './settings';
import { dayStartSql, readWarmupConfig } from './warmup';

/**
 * Daily sending budget held back for notification emails while any author can
 * be notified. Both the dispatcher and the estimate subtract it, so the
 * estimate matches what is actually dispatched. Zero (no behaviour change) when
 * notifications are off everywhere.
 */
export async function notificationReserve(db: D1Database, env: object): Promise<number> {
  if (notificationsEnabledGlobally(env)) return NOTIFICATION_RESERVE;
  try {
    const row = await db.prepare('SELECT 1 AS n FROM newsletters WHERE notify_authors = 1 OR require_approval = 1 LIMIT 1').first<{ n: number }>();
    return row ? NOTIFICATION_RESERVE : 0;
  } catch {
    return 0;
  }
}

/**
 * Estimate when a campaign finishes. With `campaignId` the campaign is already
 * released and only older campaigns count as ahead of it; without it (awaiting
 * approval) every campaign in progress does.
 */
export async function estimateForCampaign(
  db: D1Database,
  env: object,
  opts: { recipients: number; campaignId?: string; now?: Date },
): Promise<Estimate> {
  const now = opts.now ?? new Date();
  const cfg = readWarmupConfig(env as Record<string, string | undefined>);
  const warmup = await loadWarmupState(db);
  const orderKey = 'COALESCE(c.released_at, c.created_at)';
  const ahead = (await db
    .prepare(
      'SELECT COALESCE(SUM(MAX(c.total_recipients - c.sent_count - c.failed_count, 0)), 0) AS n FROM campaigns c ' +
        `WHERE c.status = 'sending' AND c.id <> ?1 AND (?1 = '' OR ${orderKey} <= (SELECT COALESCE(x.released_at, x.created_at) FROM campaigns x WHERE x.id = ?1))`,
    )
    .bind(opts.campaignId ?? '')
    .first<{ n: number }>())?.n ?? 0;
  const inFlight = (await db
    .prepare("SELECT COUNT(*) AS n FROM sends WHERE status = 'pending' AND batch_id IS NOT NULL")
    .first<{ n: number }>())?.n ?? 0;
  const paused = await db.prepare('SELECT paused_until FROM dispatch_state WHERE id = 1').first<{ paused_until: number | null }>();
  return estimateCompletion({
    now,
    recipients: opts.recipients,
    ahead,
    warmup,
    cfg,
    accountCap: warmup.dailyCap ?? cfg.fallbackDailyCap,
    sentToday: await countSentSince(db, dayStartSql(now)),
    inFlight,
    pausedUntilMs: paused?.paused_until && paused.paused_until > now.getTime() ? paused.paused_until : null,
    reserve: await notificationReserve(db, env),
  });
}
