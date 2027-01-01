-- website-signin-state: how many website accounts there are by state, when they were last used, and whether the Telegram switch has a row. Counts only. Read-only.
-- ops:min-rows 1
-- ops:max-rows 20
-- ops:max-rows-read 50000
SELECT 'account ' || COALESCE(status, '') AS what, COUNT(*) AS n, MIN(date(created_at)) AS first_day, MAX(date(created_at)) AS last_day, SUM(last_seen_at IS NULL) AS never_noted FROM portal_accounts GROUP BY status
UNION ALL
SELECT 'switch ' || key || ' = ' || CASE WHEN value IN ('true', 'false', '1', '0', '') THEN value ELSE 'other' END, 1, NULL, NULL, NULL FROM settings WHERE key IN ('customer_portal_telegram_signin_enabled')
