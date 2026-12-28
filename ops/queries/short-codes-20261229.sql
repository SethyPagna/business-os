-- short-codes-20261229: short code groups (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 100000
SELECT COUNT(*) AS texts, SUM(n) AS products, json_group_array(json_array(b, n)) AS list FROM (SELECT TRIM(barcode) AS b, COUNT(*) AS n FROM products WHERE is_active = 1 AND LENGTH(TRIM(COALESCE(barcode, ''))) BETWEEN 1 AND 5 GROUP BY TRIM(barcode) ORDER BY n DESC LIMIT 20)
