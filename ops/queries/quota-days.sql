-- quota-days: Counter totals per day (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 20000
SELECT window_key, resource, used, updated_at FROM quota_usage WHERE resource IN ('d1_rows_read','d1_rows_written') ORDER BY window_key DESC, resource LIMIT 60
