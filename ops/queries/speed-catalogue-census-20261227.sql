-- speed-catalogue-census-20261227: how many products, families and discounts the catalogue holds (counts only), and whether name_key is the lower-case trimmed name on every row.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 300000
SELECT (SELECT COUNT(*) FROM products) AS products,
       (SELECT COUNT(*) FROM products WHERE is_active = 1) AS active,
       (SELECT COUNT(*) FROM products WHERE parent_id IS NOT NULL) AS with_parent,
       (SELECT COUNT(*) FROM products WHERE name_key IS NOT lower(trim(name))) AS name_key_wrong,
       (SELECT COUNT(*) FROM products WHERE is_active = 1 AND COALESCE(name_key, '') = '') AS blank_name,
       (SELECT COUNT(*) FROM products WHERE discount_enabled = 1) AS with_discount,
       (SELECT COUNT(*) FROM promotion_rules WHERE is_active = 1) AS active_rules,
       (SELECT COUNT(DISTINCT name_key) FROM products WHERE is_active = 1) AS families;
