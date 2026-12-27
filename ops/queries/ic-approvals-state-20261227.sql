-- ic-approvals-state-20261227: How many approval rows the count list holds (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 20000
SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS waiting, COUNT(DISTINCT status) AS kinds FROM inventory_check_approvals