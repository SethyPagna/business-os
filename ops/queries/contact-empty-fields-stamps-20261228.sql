-- contact-empty-fields-stamps-20261228: contacts whose LAST change was written by a file import, and which of their fields are empty now (counts only; no name, phone,
-- address or id leaves the database). Read only. Months are UTC. Its sister contact-empty-fields-history-20261228 reads the history.
-- An import stamps updated_at as 2026-12-28T01:02:03.004Z, every other writer as 2026-12-28 01:02:03: this stays readable until the contact is changed again.
-- Columns of every row: section, month, kind, field, contacts, in_groups, largest_group.
--
--   section 'import_stamp'    contacts made by hand or by a sale, last written by an import. field 'all': every such contact; any other field: how many of them have nothing in it.
--                             That is no proof that something was there before. in_groups: written in one moment with at least two others; largest_group: the most contacts of one moment.
--   section 'import_stamp_2'  the same for contacts whose creation date has the import's form too, but is another moment: made by a file with a creation date of its own, or
--                             written by a second file.
--   section 'sale_address'    of both groups above: no address now, but a sale made before that change carries one for this contact. A strong hint, and a place to find it again.
--                             Customers and delivery contacts only; no other record carries a supplier's address.
--
-- A contact made and last written by one and the same import is left out: nothing was there before.
-- Cost: one pass over customers, suppliers and delivery contacts, and by index the sales of the stamped contacts without an address.
-- ops:min-rows 0
-- ops:max-rows 300
-- ops:max-rows-read 300000
WITH stamped AS MATERIALIZED (
  SELECT 'customer' AS kind, id, phone, trim(COALESCE(address, '')) AS address, NULL AS area, email, gender, NULL AS company, NULL AS contact_person, created_at, updated_at
  FROM customers WHERE substr(updated_at, 11, 1) = 'T' AND updated_at IS NOT created_at
  UNION ALL
  SELECT 'supplier', id, phone, trim(COALESCE(address, '')), NULL, email, gender, company, contact_person, created_at, updated_at
  FROM suppliers WHERE substr(updated_at, 11, 1) = 'T' AND updated_at IS NOT created_at
  UNION ALL
  SELECT 'delivery_contact', id, phone, trim(COALESCE(address, '')), area, NULL, gender, NULL, NULL, created_at, updated_at
  FROM delivery_contacts WHERE substr(updated_at, 11, 1) = 'T' AND updated_at IS NOT created_at
), moments AS MATERIALIZED (
  SELECT kind, updated_at, COUNT(*) AS size FROM stamped GROUP BY kind, updated_at
), contacts AS MATERIALIZED (
  SELECT CASE WHEN substr(s.created_at, 11, 1) = 'T' THEN 'import_stamp_2' ELSE 'import_stamp' END AS section, s.kind, s.id, s.updated_at, substr(s.updated_at, 1, 7) AS month, m.size,
    s.address GLOB '*"address":"[^"]*' OR s.address GLOB '*"area":"[^"]*' OR s.address GLOB '[[]"[^"]*' OR (s.address <> '' AND substr(s.address, 1, 1) <> '[') AS has_address,
    s.phone, s.area, s.email, s.gender, s.company, s.contact_person
  FROM stamped s JOIN moments m ON m.kind = s.kind AND m.updated_at = s.updated_at
)
SELECT c.section AS section, c.month AS month, c.kind AS kind, f.value AS field, COUNT(*) AS contacts, SUM(c.size >= 3) AS in_groups, MAX(c.size) AS largest_group
FROM contacts c CROSS JOIN json_each('["all","phone","address","area","email","gender","company","contact_person"]') f
WHERE CASE f.value
  WHEN 'all' THEN 1
  WHEN 'address' THEN NOT c.has_address
  WHEN 'phone' THEN trim(COALESCE(c.phone, '')) = ''
  WHEN 'gender' THEN trim(COALESCE(c.gender, '')) = ''
  WHEN 'email' THEN c.kind <> 'delivery_contact' AND trim(COALESCE(c.email, '')) = ''
  WHEN 'area' THEN c.kind = 'delivery_contact' AND trim(COALESCE(c.area, '')) = ''
  WHEN 'company' THEN c.kind = 'supplier' AND trim(COALESCE(c.company, '')) = ''
  WHEN 'contact_person' THEN c.kind = 'supplier' AND trim(COALESCE(c.contact_person, '')) = ''
END
GROUP BY c.section, c.month, c.kind, f.value
UNION ALL
SELECT 'sale_address', c.month, c.kind, 'address', COUNT(*), SUM(c.size >= 3), MAX(c.size)
FROM contacts c
WHERE NOT c.has_address AND CASE c.kind
  WHEN 'customer' THEN EXISTS (SELECT 1 FROM sales s WHERE s.customer_id = c.id AND trim(COALESCE(s.customer_address, '')) NOT IN ('', '[]')
    AND replace(substr(s.created_at, 1, 19), 'T', ' ') < replace(substr(c.updated_at, 1, 19), 'T', ' '))
  WHEN 'delivery_contact' THEN EXISTS (SELECT 1 FROM sales s WHERE s.delivery_contact_id = c.id AND trim(COALESCE(s.delivery_contact_address, '')) NOT IN ('', '[]')
    AND replace(substr(s.created_at, 1, 19), 'T', ' ') < replace(substr(c.updated_at, 1, 19), 'T', ' '))
  ELSE 0 END
GROUP BY c.month, c.kind
ORDER BY 1, 2, 3, 4
