-- cost-log-counts-20261229: cost log counts (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 3000000
SELECT (SELECT COUNT(*) FROM audit_logs WHERE action = 'cost_override' AND entity = 'product' AND json_extract(CASE WHEN json_valid(details) THEN details ELSE '{}' END, '$.cost_review.version') = 1) AS cost_rows,
 (SELECT COUNT(*) FROM products WHERE cost_review_key IS NOT NULL) AS open_costs,
 (SELECT COUNT(*) FROM products WHERE cost_review_key IS NOT NULL AND is_active = 1) AS open_costs_active,
 (SELECT MIN(substr(created_at, 1, 10)) FROM audit_logs WHERE action = 'cost_override' AND entity = 'product') AS first_day,
 (SELECT COUNT(*) FROM audit_logs) AS log_rows
