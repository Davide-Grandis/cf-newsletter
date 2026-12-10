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

// Settings that change the emails themselves. They are read again each time a batch is sent, so
// editing them while a campaign is being delivered would give its recipients different emails.
// (reply-to is copied onto the campaign when it is ingested, so it is not in this list.)
export const EMAIL_SETTING_FIELDS = [
  'from_address', 'from_name',
  'footer_html', 'footer_text', 'footer_incoming',
  'mail_merge_enabled', 'mail_merge_incoming', 'mail_merge_html', 'mail_merge_text',
  'tracking_enabled',
] as const;

/**
 * True when the newsletter bound to `?` has a campaign released for delivery and not finished.
 * A paused campaign (sending held after an account-level error) does not count, so the sender
 * address that caused the pause can be fixed.
 */
export const NEWSLETTER_BEING_SENT_SQL =
  "EXISTS (SELECT 1 FROM campaigns c WHERE c.newsletter_id = ? AND c.status = 'sending' AND c.released_at IS NOT NULL " +
  "AND (c.delivery_state IS NULL OR c.delivery_state <> 'paused'))";

export const SENDING_CONFLICT = {
  code: 'campaign_sending_in_progress',
  message: 'A campaign is being sent for this newsletter. Sender, footer, mail merge and tracking settings can be changed when it has finished.',
} as const;
