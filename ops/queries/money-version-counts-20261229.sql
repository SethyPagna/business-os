-- money-version-counts-20261229: money version counts (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 300000
SELECT (SELECT COUNT(*) FROM sales WHERE money_precision_version = 0 AND calculated_total_usd IS NOT NULL) AS sales_mixed,
 (SELECT COUNT(*) FROM sales WHERE money_precision_version = 0) AS sales_old, (SELECT COUNT(*) FROM sales) AS sales_all,
 (SELECT COUNT(*) FROM returns WHERE money_precision_version = 0) AS returns_old, (SELECT COUNT(*) FROM returns) AS returns_all
