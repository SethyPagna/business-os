-- r44-members: website members (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 50000
SELECT (SELECT COUNT(*) FROM portal_accounts) AS members, (SELECT COUNT(*) FROM portal_accounts WHERE created_at >= '2026-12-01') AS new_this_month
