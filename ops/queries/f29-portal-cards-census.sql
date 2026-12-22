-- f29-portal-cards-census: read-only census for the public catalogue card store design (F29). Counts and two settings flags only: no names, ids or customer data.
-- One row of scalars (no compound SELECT):
--   show_out_of_stock, show_stock_status      the two storefront stock settings as stored (NULL = never set, the code then reads true)
--   active_products, group_headers             products with is_active = 1; of those, header rows (is_group = 1)
--   with_parent, blank_name                    active products with a parent; with a blank name (their family key is 'id:N')
--   multi_brands, multi_categories             active products whose multi-value brands / categories column is not empty
--   discount_enabled                           active products with their own discount switched on
--   rules_active, rules_products, rules_category, rules_brand, rules_other   active promotion rules, by scope_type
--   families                                   distinct family keys among active products (the cards a browse ranks)
--   families_brand_differs, families_category_differs   families whose rows do not agree on lower(trim(brand)) / lower(trim(category))
--   distinct_brands, distinct_categories       distinct non-blank lower(trim()) values among active products
--   largest_brand_families, largest_category_families   the most families one brand / one category holds
--   brand_letter_1 .. brand_letter_5           the five largest family counts per first letter of the brand (the letter rail's biggest buckets)
-- Read cost: products is read twice (once joined to its parents for the family key), promotion_rules once, settings by key.
-- Run it once, not on a schedule.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
WITH fam AS MATERIALIZED (
  SELECT COALESCE(NULLIF(COALESCE(parent.name_key, p.name_key), ''), 'id:' || COALESCE(parent.id, p.id)) AS fk,
         lower(trim(COALESCE(p.brand, ''))) AS b,
         lower(trim(COALESCE(p.category, ''))) AS c,
         COALESCE(p.is_group, 0) AS is_group,
         p.parent_id AS parent_id,
         trim(COALESCE(p.name, '')) AS name,
         trim(COALESCE(p.brands, '')) AS brands,
         trim(COALESCE(p.categories, '')) AS categories,
         COALESCE(p.discount_enabled, 0) AS discount_enabled
  FROM products p
  LEFT JOIN products parent ON parent.id = p.parent_id
  WHERE p.is_active = 1
),
per AS MATERIALIZED (
  SELECT fk, COUNT(DISTINCT b) AS nb, COUNT(DISTINCT c) AS nc, MIN(b) AS b1, MIN(c) AS c1 FROM fam GROUP BY fk
),
letters AS MATERIALIZED (
  SELECT COUNT(*) AS n FROM per WHERE b1 <> '' GROUP BY upper(substr(b1, 1, 1))
),
rules AS MATERIALIZED (
  SELECT scope_type FROM promotion_rules WHERE is_active = 1
)
SELECT
  (SELECT value FROM settings WHERE key = 'customer_portal_show_out_of_stock_products') AS show_out_of_stock,
  (SELECT value FROM settings WHERE key = 'customer_portal_show_stock_status') AS show_stock_status,
  (SELECT COUNT(*) FROM fam) AS active_products,
  (SELECT COUNT(*) FROM fam WHERE is_group = 1) AS group_headers,
  (SELECT COUNT(*) FROM fam WHERE parent_id IS NOT NULL) AS with_parent,
  (SELECT COUNT(*) FROM fam WHERE name = '') AS blank_name,
  (SELECT COUNT(*) FROM fam WHERE brands NOT IN ('', '[]')) AS multi_brands,
  (SELECT COUNT(*) FROM fam WHERE categories NOT IN ('', '[]')) AS multi_categories,
  (SELECT COUNT(*) FROM fam WHERE discount_enabled = 1) AS discount_enabled,
  (SELECT COUNT(*) FROM rules) AS rules_active,
  (SELECT COUNT(*) FROM rules WHERE scope_type = 'products') AS rules_products,
  (SELECT COUNT(*) FROM rules WHERE scope_type = 'category') AS rules_category,
  (SELECT COUNT(*) FROM rules WHERE scope_type = 'brand') AS rules_brand,
  (SELECT COUNT(*) FROM rules WHERE scope_type NOT IN ('products', 'category', 'brand')) AS rules_other,
  (SELECT COUNT(*) FROM per) AS families,
  (SELECT COUNT(*) FROM per WHERE nb > 1) AS families_brand_differs,
  (SELECT COUNT(*) FROM per WHERE nc > 1) AS families_category_differs,
  (SELECT COUNT(DISTINCT b) FROM fam WHERE b <> '') AS distinct_brands,
  (SELECT COUNT(DISTINCT c) FROM fam WHERE c <> '') AS distinct_categories,
  (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM per WHERE b1 <> '' GROUP BY b1)) AS largest_brand_families,
  (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM per WHERE c1 <> '' GROUP BY c1)) AS largest_category_families,
  (SELECT n FROM letters ORDER BY n DESC LIMIT 1 OFFSET 0) AS brand_letter_1,
  (SELECT n FROM letters ORDER BY n DESC LIMIT 1 OFFSET 1) AS brand_letter_2,
  (SELECT n FROM letters ORDER BY n DESC LIMIT 1 OFFSET 2) AS brand_letter_3,
  (SELECT n FROM letters ORDER BY n DESC LIMIT 1 OFFSET 3) AS brand_letter_4,
  (SELECT n FROM letters ORDER BY n DESC LIMIT 1 OFFSET 4) AS brand_letter_5
