-- history-size-20261227: Size and age of the history (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
SELECT (SELECT value FROM settings WHERE key = 'audit_log_retention_days') AS retention_setting,
 (SELECT COUNT(*) FROM audit_logs) AS history_rows, (SELECT MIN(created_at) FROM audit_logs) AS oldest_row,
 (SELECT COUNT(*) FROM audit_logs WHERE created_at >= datetime('now','-7 days')) AS rows_last_7_days
