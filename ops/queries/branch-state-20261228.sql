-- branch-state-20261228: branch state counts (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT (SELECT COUNT(*) FROM branches WHERE is_active = 1) AS branches_on, (SELECT COUNT(*) FROM branches WHERE is_active = 0) AS branches_off,
 (SELECT COUNT(*) FROM branch_stock s JOIN branches b ON b.id = s.branch_id WHERE b.is_active = 0 AND s.quantity <> 0) AS off_rows_with_stock,
 (SELECT COUNT(*) FROM branch_batch_stock s JOIN branches b ON b.id = s.branch_id WHERE b.is_active = 0 AND s.quantity <> 0) AS off_dates_with_stock
