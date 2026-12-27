-- r44-rate-and-ids: rates and history ids (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 60000
SELECT (SELECT COUNT(*) FROM settings WHERE key = 'change_exchange_rate' AND TRIM(COALESCE(value,'')) NOT IN ('','null','""','0')) AS change_rate_set, (SELECT value FROM settings WHERE key = 'change_exchange_rate') AS change_rate, (SELECT value FROM settings WHERE key = 'exchange_rate') AS rate, (SELECT COUNT(*) FROM audit_logs WHERE entity_id LIKE '%.0') AS history_ids_point_zero
