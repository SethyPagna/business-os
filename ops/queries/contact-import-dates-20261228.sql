-- contact-import-dates-20261228: for the contacts of section 'import_stamp_2' of contact-empty-fields-stamps-20261228, where their creation date comes from (counts and dates
-- only; no name, phone, address or id leaves the database). Read only. One row per kind and moment of the last change.
--   contacts            contacts whose creation date and last change both have the import's form, at different moments
--   created_from_file   creation date at exactly midnight UTC or 17:00 UTC (midnight in Cambodia): a date typed in the file's own column, so ONE file can have made them
--   created_by_import   creation date with a time of day of its own: the moment an EARLIER import made them, so a second file wrote them afterwards
--   creation_moments    different creation dates among them (1 with created_by_import = contacts: one earlier import made them all)
--   first_created, last_created, written_at   those moments
--   notes_kept          contacts of the group that still have a note
-- created_by_import above 0 means: the fields that are empty now may have been filled between written_at and first_created; a backup of that time can tell.
-- Cost: one pass over customers, suppliers and delivery contacts.
-- ops:min-rows 0
-- ops:max-rows 200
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
