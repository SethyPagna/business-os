-- contact-fields-history-20261228: contact fields by month (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 300000
WITH fields(field) AS (
  SELECT value FROM json_each('["phone","address","area","email","gender","company","contact_person","extra_option"]')
), history AS MATERIALIZED (
  SELECT entity, action, entity_id, COALESCE(user_id, 0) AS person, created_at, details, old_value, new_value
  FROM audit_logs WHERE entity IN ('customer', 'supplier', 'delivery_contact', 'import_job')
), changes AS MATERIALIZED (
  SELECT entity, entity_id, person, created_at, old_value, new_value,
    trim(COALESCE(json_extract(old_value, '$.address'), '')) AS old_address, trim(COALESCE(json_extract(new_value, '$.address'), '')) AS new_address
  FROM history WHERE entity <> 'import_job' AND action = 'update' AND json_valid(old_value) AND json_valid(new_value)
), emptied AS MATERIALIZED (
  SELECT c.entity AS kind, c.entity_id AS contact, substr(c.created_at, 1, 7) AS month, c.person || ' ' || substr(c.created_at, 1, 15) AS moment, f.field
  FROM changes c CROSS JOIN fields f
  WHERE CASE f.field
    WHEN 'address' THEN
      (c.old_address GLOB '*"address":"[^"]*' OR c.old_address GLOB '*"area":"[^"]*' OR c.old_address GLOB '[[]"[^"]*' OR (c.old_address <> '' AND substr(c.old_address, 1, 1) <> '['))
      AND NOT (c.new_address GLOB '*"address":"[^"]*' OR c.new_address GLOB '*"area":"[^"]*' OR c.new_address GLOB '[[]"[^"]*' OR (c.new_address <> '' AND substr(c.new_address, 1, 1) <> '['))
    WHEN 'extra_option' THEN length(replace(c.old_address, '"label":', '"label": ')) - length(c.old_address) > length(replace(c.new_address, '"label":', '"label": ')) - length(c.new_address)
      AND length(replace(c.old_address, '"label":', '"label": ')) - length(c.old_address) > 1
    ELSE trim(COALESCE(json_extract(c.old_value, '$.' || f.field), '')) <> '' AND trim(COALESCE(json_extract(c.new_value, '$.' || f.field), '')) = ''
  END
), hand_groups AS MATERIALIZED (
  SELECT kind, moment, COUNT(DISTINCT contact) AS size FROM emptied GROUP BY kind, moment
)
SELECT 'history' AS section, e.month, e.kind, e.field, COUNT(DISTINCT e.contact) AS contacts,
  COUNT(DISTINCT CASE WHEN g.size >= 3 THEN e.contact END) AS in_groups, MAX(g.size) AS largest_group
FROM emptied e JOIN hand_groups g ON g.kind = e.kind AND g.moment = e.moment
GROUP BY e.month, e.kind, e.field
UNION ALL
SELECT 'imports', substr(h.created_at, 1, 7), json_extract(h.details, '$.jobType'), 'all', COUNT(*), 0, 0
FROM history h
WHERE h.entity = 'import_job' AND h.action = 'import_job_approve' AND json_valid(h.details) AND json_extract(h.details, '$.jobType') IN ('customers', 'suppliers', 'delivery_contacts')
GROUP BY substr(h.created_at, 1, 7), json_extract(h.details, '$.jobType')
UNION ALL
SELECT 'reach', substr(MIN(created_at), 1, 7), 'customer, supplier, delivery_contact', 'all', COUNT(*), 0, 0 FROM changes
ORDER BY 1, 2, 3, 4
