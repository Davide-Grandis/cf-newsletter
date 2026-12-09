-- API token names are unique (case-insensitive). Additive: one index.
-- Any existing duplicate gets its client id appended so the index can be created.
UPDATE api_clients
   SET name = substr(name, 1, 40) || ' (' || substr(client_id, 1, 8) || ')'
 WHERE rowid NOT IN (SELECT MIN(rowid) FROM api_clients GROUP BY name COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_clients_name ON api_clients(name COLLATE NOCASE);
