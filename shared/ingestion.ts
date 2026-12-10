// A campaign is being ingested while the ingest worker (or, for campaigns that
// waited for approval, the consumer) is still turning it into pending sends:
//  - no approval needed: status 'sending' until `released_at` is set at the end of ingest;
//  - approved: from the approval until the consumer releases it.
// Both are seconds-long windows; the age limit keeps a crashed ingest from
// blocking a newsletter forever.
export const INGESTION_WINDOW_MINUTES = 10;

export const INGESTING_CAMPAIGN_SQL =
  `(c.approval_state IS NULL AND c.status = 'sending' AND c.released_at IS NULL AND c.created_at > datetime('now', '-${INGESTION_WINDOW_MINUTES} minutes')) ` +
  `OR (c.approval_state = 'approved' AND c.approval_decided_at > datetime('now', '-${INGESTION_WINDOW_MINUTES} minutes'))`;

/** SQL condition (usable in a WHERE clause) that is true when the newsletter bound to `?` has a campaign being ingested. */
export const NEWSLETTER_BEING_INGESTED_SQL =
  `EXISTS (SELECT 1 FROM campaigns c WHERE c.newsletter_id = ? AND (${INGESTING_CAMPAIGN_SQL}))`;

export const INGESTION_CONFLICT = {
  code: 'campaign_ingestion_in_progress',
  message: 'A campaign is being ingested for this newsletter. Try again in a minute.',
  retryAfterSeconds: 30,
} as const;
