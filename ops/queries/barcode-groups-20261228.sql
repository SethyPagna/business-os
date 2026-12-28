-- barcode-groups-20261228: barcode group sizes (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 100000
SELECT COUNT(*) AS shared_texts, MAX(n) AS largest_group FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND TRIM(COALESCE(barcode, '')) <> '' GROUP BY TRIM(barcode) HAVING COUNT(*) > 1)
