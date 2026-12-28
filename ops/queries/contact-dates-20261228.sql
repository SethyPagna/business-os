-- contact-dates-20261228: contact dates by moment (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 100000
WITH written AS MATERIALIZED (
  SELECT 'customer' AS kind, created_at, updated_at, notes FROM customers WHERE substr(updated_at, 11, 1) = 'T' AND substr(created_at, 11, 1) = 'T' AND updated_at IS NOT created_at
  UNION ALL
  SELECT 'supplier', created_at, updated_at, notes FROM suppliers WHERE substr(updated_at, 11, 1) = 'T' AND substr(created_at, 11, 1) = 'T' AND updated_at IS NOT created_at
  UNION ALL
  SELECT 'delivery_contact', created_at, updated_at, notes FROM delivery_contacts WHERE substr(updated_at, 11, 1) = 'T' AND substr(created_at, 11, 1) = 'T' AND updated_at IS NOT created_at
)
SELECT kind, updated_at AS written_at, COUNT(*) AS contacts,
  SUM(substr(created_at, 12, 8) IN ('00:00:00', '17:00:00')) AS created_from_file,
  SUM(substr(created_at, 12, 8) NOT IN ('00:00:00', '17:00:00')) AS created_by_import,
  COUNT(DISTINCT created_at) AS creation_moments, MIN(created_at) AS first_created, MAX(created_at) AS last_created,
  SUM(trim(COALESCE(notes, '')) <> '') AS notes_kept
FROM written
GROUP BY kind, updated_at
ORDER BY kind, updated_at
