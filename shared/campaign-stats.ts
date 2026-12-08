// Statistics of a finished campaign, for the author's completion email.

export interface CampaignStats {
  recipientsAtStart: number;
  total: number;
  sent: number;
  failed: number;
  /** Subscribers who left (or became unreachable) before their email was sent. */
  skipped: number;
  /** Sent but later bounced, by classification. */
  bounced: { hard: number; soft: number; block: number; other: number };
  failureReasons: Array<{ reason: string; count: number }>;
  trackedSends: number;
  uniqueOpens: number;
  uniqueClicks: number;
  topLinks: Array<{ url: string; clicks: number }>;
  unsubscribes: number;
  complaints: number;
  downloads: number;
  perDay: Array<{ date: string; sent: number }>;
}

interface StatsCampaign {
  id: string;
  recipients_at_start: number | null;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
}

export async function loadCampaignStats(db: D1Database, c: StatsCampaign): Promise<CampaignStats> {
  const id = c.id;
  const [bounces, reasons, engagement, links, perDay, tracked] = await Promise.all([
    db.prepare("SELECT substr(COALESCE(url, ''), 1, instr(COALESCE(url, '') || ':', ':') - 1) AS kind, COUNT(DISTINCT subscriber_id) AS n FROM events WHERE campaign_id = ? AND type = 'bounce' GROUP BY kind").bind(id).all<{ kind: string; n: number }>(),
    db.prepare("SELECT substr(COALESCE(error, 'unknown'), 1, 120) AS reason, COUNT(*) AS n FROM sends WHERE campaign_id = ? AND status = 'failed' GROUP BY reason ORDER BY n DESC LIMIT 3").bind(id).all<{ reason: string; n: number }>(),
    db.prepare("SELECT type, COUNT(DISTINCT subscriber_id) AS subs, COUNT(*) AS n FROM events WHERE campaign_id = ? AND type IN ('open','click','unsubscribe','complaint','download') GROUP BY type").bind(id).all<{ type: string; subs: number; n: number }>(),
    db.prepare("SELECT url, COUNT(*) AS n FROM events WHERE campaign_id = ? AND type = 'click' AND url IS NOT NULL GROUP BY url ORDER BY n DESC LIMIT 5").bind(id).all<{ url: string; n: number }>(),
    db.prepare("SELECT date(sent_at) AS day, COUNT(*) AS n FROM sends WHERE campaign_id = ? AND sent_at IS NOT NULL GROUP BY day ORDER BY day").bind(id).all<{ day: string; n: number }>(),
    db.prepare('SELECT COUNT(*) AS n FROM sends WHERE campaign_id = ? AND tracked = 1').bind(id).first<{ n: number }>(),
  ]);
  const bounced = { hard: 0, soft: 0, block: 0, other: 0 };
  for (const row of bounces.results ?? []) {
    if (row.kind === 'hard' || row.kind === 'soft' || row.kind === 'block') bounced[row.kind] += row.n;
    else bounced.other += row.n;
  }
  const by = (type: string) => (engagement.results ?? []).find((r) => r.type === type);
  const start = c.recipients_at_start ?? c.total_recipients;
  return {
    recipientsAtStart: start,
    total: c.total_recipients,
    sent: c.sent_count,
    failed: c.failed_count,
    skipped: Math.max(0, start - c.total_recipients),
    bounced,
    failureReasons: (reasons.results ?? []).map((r) => ({ reason: r.reason, count: r.n })),
    trackedSends: tracked?.n ?? 0,
    uniqueOpens: by('open')?.subs ?? 0,
    uniqueClicks: by('click')?.subs ?? 0,
    topLinks: (links.results ?? []).map((r) => ({ url: r.url, clicks: r.n })),
    unsubscribes: by('unsubscribe')?.subs ?? 0,
    complaints: by('complaint')?.subs ?? 0,
    downloads: by('download')?.n ?? 0,
    perDay: (perDay.results ?? []).map((r) => ({ date: r.day, sent: r.n })),
  };
}
