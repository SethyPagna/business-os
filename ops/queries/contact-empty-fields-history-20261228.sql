-- contact-empty-fields-history-20261228: contacts whose history has a change of a field from a value to nothing, by month (counts only; no name, phone, address or id
-- leaves the database). Read only. Months are UTC. Its sister contact-empty-fields-stamps-20261228 reads the contacts themselves.
-- Columns of every row: section, month, kind, field, contacts, in_groups, largest_group.
--
--   section 'history'  contacts with such a change. in_groups: contacts changed by one person together with at least two others of the same kind within ten minutes;
--                      largest_group: the most contacts of such a group. field 'extra_option': the contact had more contact options before the change than after it.
--   section 'imports'  contact imports confirmed in that month, as far as the history keeps them (contacts = number of imports).
--   section 'reach'    month = first month with a contact change in the history, contacts = number of such changes. Nothing older can show under 'history'.
--
-- An import keeps old values in the history of a contact since release 45; before that 'history' holds changes by hand, by the bulk window and by a merge.
-- Cost: the history rows of four entities, once, by the index on entity.
-- ops:min-rows 1
-- ops:max-rows 400
-- ops:max-rows-read 200000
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
