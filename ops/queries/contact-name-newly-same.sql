-- contact-name-newly-same: how many contacts become "the same name" only because of the wider name rule
-- (contactNameSql in cloudflare/src/lib/contactDuplicates.ts: invisible characters removed, Unicode spaces made one space).
-- The old rule was lower(trim(name)) for customers and lower(trim(COALESCE(name, ''))) for suppliers and delivery contacts.
-- Counts only: no name, phone or id leaves the database. Read only.
--
-- Rows counted: every supplier and every delivery contact, and every customer except the anonymous checkout
-- identities (is_anonymous = 1), which the Worker's duplicate check leaves out of its candidates. These tables have no
-- deleted, inactive or merged marker, so nothing else is left out.
--
-- One row per table:
--   rows_total                  rows counted (see above)
--   rows_whose_key_changes      rows whose comparison key is different under the new rule than under the old one
--   groups_same_old_rule        names (old key, not empty) shared by more than one row under the old rule
--   groups_same_new_rule        the same, under the new rule
--   groups_newly_same           new-rule names that bring together rows that had different old keys
--   rows_in_newly_same_groups   all rows in those groups, including any that already matched each other before
--
-- SQL cannot see names that differ only by Unicode composition (the Worker also checks the NFD form), so this count
-- is a lower bound for that one case.
-- ops:min-rows 3
-- ops:max-rows 3
-- ops:max-rows-read 58814
WITH contact_keys AS MATERIALIZED (
  SELECT 'suppliers' AS table_name, lower(trim(COALESCE(name, ''))) AS old_key,
    lower(trim(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(COALESCE(name, ''), char(8203), ''), char(8204), ''), char(8205), ''), char(8288), ''), char(65279), ''), char(173), ''), char(9), ' '), char(10), ' '), char(11), ' '), char(12), ' '), char(13), ' '), char(160), ' '), char(5760), ' '), char(8192), ' '), char(8193), ' '), char(8194), ' '), char(8195), ' '), char(8196), ' '), char(8197), ' '), char(8198), ' '), char(8199), ' '), char(8200), ' '), char(8201), ' '), char(8202), ' '), char(8232), ' '), char(8233), ' '), char(8239), ' '), char(8287), ' '), char(12288), ' '), '  ', ' '), '  ', ' '), '  ', ' '))) AS new_key
  FROM suppliers
  UNION ALL
  SELECT 'customers', lower(trim(name)),
    lower(trim(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(COALESCE(name, ''), char(8203), ''), char(8204), ''), char(8205), ''), char(8288), ''), char(65279), ''), char(173), ''), char(9), ' '), char(10), ' '), char(11), ' '), char(12), ' '), char(13), ' '), char(160), ' '), char(5760), ' '), char(8192), ' '), char(8193), ' '), char(8194), ' '), char(8195), ' '), char(8196), ' '), char(8197), ' '), char(8198), ' '), char(8199), ' '), char(8200), ' '), char(8201), ' '), char(8202), ' '), char(8232), ' '), char(8233), ' '), char(8239), ' '), char(8287), ' '), char(12288), ' '), '  ', ' '), '  ', ' '), '  ', ' ')))
  FROM customers
  WHERE COALESCE(is_anonymous, 0) = 0
  UNION ALL
  SELECT 'delivery_contacts', lower(trim(COALESCE(name, ''))),
    lower(trim(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(COALESCE(name, ''), char(8203), ''), char(8204), ''), char(8205), ''), char(8288), ''), char(65279), ''), char(173), ''), char(9), ' '), char(10), ' '), char(11), ' '), char(12), ' '), char(13), ' '), char(160), ' '), char(5760), ' '), char(8192), ' '), char(8193), ' '), char(8194), ' '), char(8195), ' '), char(8196), ' '), char(8197), ' '), char(8198), ' '), char(8199), ' '), char(8200), ' '), char(8201), ' '), char(8202), ' '), char(8232), ' '), char(8233), ' '), char(8239), ' '), char(8287), ' '), char(12288), ' '), '  ', ' '), '  ', ' '), '  ', ' ')))
  FROM delivery_contacts
),
old_groups AS (
  SELECT table_name, COUNT(*) AS n FROM contact_keys WHERE old_key <> '' GROUP BY table_name, old_key
),
new_groups AS MATERIALIZED (
  SELECT table_name, COUNT(*) AS n, COUNT(DISTINCT old_key) AS old_keys
  FROM contact_keys WHERE new_key <> '' GROUP BY table_name, new_key
),
totals AS (
  SELECT table_name, COUNT(*) AS rows_total, SUM(COALESCE(old_key, '') <> new_key) AS rows_changed
  FROM contact_keys GROUP BY table_name
),
old_counts AS (
  SELECT table_name, SUM(n > 1) AS same FROM old_groups GROUP BY table_name
),
new_counts AS (
  SELECT table_name, SUM(n > 1) AS same, SUM(old_keys > 1) AS newly,
    SUM(CASE WHEN old_keys > 1 THEN n ELSE 0 END) AS newly_rows
  FROM new_groups GROUP BY table_name
),
wanted(table_name, position) AS (
  VALUES ('suppliers', 1), ('customers', 2), ('delivery_contacts', 3)
)
SELECT w.table_name,
  COALESCE(t.rows_total, 0) AS rows_total,
  COALESCE(t.rows_changed, 0) AS rows_whose_key_changes,
  COALESCE(o.same, 0) AS groups_same_old_rule,
  COALESCE(n.same, 0) AS groups_same_new_rule,
  COALESCE(n.newly, 0) AS groups_newly_same,
  COALESCE(n.newly_rows, 0) AS rows_in_newly_same_groups
FROM wanted w
LEFT JOIN totals t ON t.table_name = w.table_name
LEFT JOIN old_counts o ON o.table_name = w.table_name
LEFT JOIN new_counts n ON n.table_name = w.table_name
ORDER BY w.position;
