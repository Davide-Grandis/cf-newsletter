-- Existing installs only: settings that were saved explicitly override the built-in
-- defaults, so add the new .docx MIME type and the macro-enabled Office extensions
-- to them. Installs using the defaults need nothing (the new defaults apply).
UPDATE settings SET value = value || ',application/vnd.openxmlformats-officedocument.wordprocessingml.document', updated_at = datetime('now')
WHERE key = 'ALLOWED_MIME' AND TRIM(value) <> ''
  AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,application/vnd.openxmlformats-officedocument.wordprocessingml.document,%'
  AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,*,%'
  AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,*/*,%';
UPDATE settings SET value = value || ',docm', updated_at = datetime('now')
WHERE key = 'BLOCKED_EXTENSIONS' AND TRIM(value) <> '' AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,docm,%';
UPDATE settings SET value = value || ',dotm', updated_at = datetime('now')
WHERE key = 'BLOCKED_EXTENSIONS' AND TRIM(value) <> '' AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,dotm,%';
UPDATE settings SET value = value || ',xlsm', updated_at = datetime('now')
WHERE key = 'BLOCKED_EXTENSIONS' AND TRIM(value) <> '' AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,xlsm,%';
UPDATE settings SET value = value || ',xlam', updated_at = datetime('now')
WHERE key = 'BLOCKED_EXTENSIONS' AND TRIM(value) <> '' AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,xlam,%';
UPDATE settings SET value = value || ',pptm', updated_at = datetime('now')
WHERE key = 'BLOCKED_EXTENSIONS' AND TRIM(value) <> '' AND ',' || REPLACE(LOWER(value), ' ', '') || ',' NOT LIKE '%,pptm,%';
