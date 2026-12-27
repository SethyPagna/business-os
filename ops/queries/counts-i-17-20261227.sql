-- counts-i-17-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM sales WHERE receipt_number LIKE 'IMP-%') AS sales_from_a_stock_sheet,
 (SELECT COUNT(*) FROM sales WHERE receipt_number LIKE 'IMP-%' AND exchange_rate=4100 AND COALESCE(total_khr,0)=0 AND total_usd>0) AS of_these_at_4100_without_riel
;
