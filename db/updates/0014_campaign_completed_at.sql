ALTER TABLE campaigns ADD COLUMN completed_at TEXT;
UPDATE campaigns SET completed_at = COALESCE((SELECT MAX(s.sent_at) FROM sends s WHERE s.campaign_id = campaigns.id), created_at)
WHERE status = 'done' AND completed_at IS NULL;
