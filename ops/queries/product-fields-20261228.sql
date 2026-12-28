-- product-fields-20261228: product fields as one row (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 100000
SELECT json_group_array(json_array(id, name, brand, category, unit, CASE WHEN TRIM(COALESCE(barcode, '')) = '' THEN 0 WHEN LENGTH(TRIM(barcode)) < 6 THEN 1 ELSE 2 END)) AS list FROM products WHERE is_active = 1
