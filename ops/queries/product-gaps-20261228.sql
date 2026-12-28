-- product-gaps-20261228: product field gaps (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT COUNT(*) AS active, SUM(TRIM(COALESCE(brand, '')) = '') AS no_brand, SUM(TRIM(COALESCE(category, '')) = '') AS no_category, SUM(TRIM(COALESCE(unit, '')) = '') AS no_unit, SUM(TRIM(COALESCE(barcode, '')) = '') AS no_barcode,
 SUM(TRIM(COALESCE(brand, '')) = '' OR TRIM(COALESCE(category, '')) = '' OR TRIM(COALESCE(unit, '')) = '' OR TRIM(COALESCE(barcode, '')) = '') AS any_gap,
 COUNT(DISTINCT LOWER(TRIM(brand))) AS brands, COUNT(DISTINCT LOWER(TRIM(category))) AS categories, COUNT(DISTINCT LOWER(TRIM(unit))) AS units,
 (SELECT json_group_array(json_array(c, n)) FROM (SELECT TRIM(category) AS c, COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY LOWER(TRIM(category)) ORDER BY n DESC LIMIT 40)) AS top_categories,
 (SELECT json_group_array(json_array(c, n)) FROM (SELECT TRIM(unit) AS c, COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY LOWER(TRIM(unit)) ORDER BY n DESC LIMIT 25)) AS top_units
FROM products WHERE is_active = 1
