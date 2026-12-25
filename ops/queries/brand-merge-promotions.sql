-- brand-merge-promotions: does a promotion name a brand that is spelled more than one way, so that merging the
-- spellings would change which products it covers? One row of counts (read-only, no names).
--   brand_rules / brand_rules_active       promotions that cover one brand; of those, switched on
--   rules_total                            all promotions (control)
--   spelling_groups                        brands of active products written in two or more ways, letters and digits
--                                          compared without spaces, dots, hyphens and quotes
--   brand_rules_on_a_group                 brand promotions whose brand is one of those groups
-- Counts only; values stay in the encrypted file.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 60000
WITH spelled AS MATERIALIZED (
  SELECT trim(brand) AS brand, replace(replace(replace(replace(replace(lower(trim(brand)), ' ', ''), '-', ''), '.', ''), '''', ''), '’', '') AS k
  FROM products WHERE is_active = 1 AND trim(COALESCE(brand, '')) <> '' GROUP BY trim(brand)
),
doubled AS MATERIALIZED (SELECT k FROM spelled GROUP BY k HAVING COUNT(*) > 1)
SELECT
  (SELECT COUNT(*) FROM promotion_rules WHERE scope_type = 'brand') AS brand_rules,
  (SELECT COUNT(*) FROM promotion_rules WHERE scope_type = 'brand' AND is_active = 1) AS brand_rules_active,
  (SELECT COUNT(*) FROM promotion_rules) AS rules_total,
  (SELECT COUNT(*) FROM doubled) AS spelling_groups,
  (SELECT COUNT(*) FROM promotion_rules WHERE scope_type = 'brand'
     AND replace(replace(replace(replace(replace(lower(trim(COALESCE(brand, ''))), ' ', ''), '-', ''), '.', ''), '''', ''), '’', '') IN (SELECT k FROM doubled)) AS brand_rules_on_a_group
