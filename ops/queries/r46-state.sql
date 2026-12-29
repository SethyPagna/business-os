-- r46-state: table state before a release (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT (SELECT COUNT(*) FROM inventory_check_approvals WHERE status = 'pending') AS approvals_open,
 (SELECT COUNT(*) FROM inventory_check_approvals WHERE applying_request_id IS NOT NULL) AS approvals_running,
 (SELECT COUNT(*) FROM import_jobs WHERE status = 'awaiting_review') AS jobs_waiting,
 (SELECT COUNT(*) FROM import_jobs WHERE status = 'queued' OR status LIKE '%ing') AS jobs_running,
 (SELECT COUNT(*) FROM branch_stock s JOIN branches b ON b.id = s.branch_id WHERE b.is_active = 0 AND s.quantity <> 0)
 + (SELECT COUNT(*) FROM branch_batch_stock s JOIN branches b ON b.id = s.branch_id WHERE b.is_active = 0 AND s.quantity <> 0) AS off_stock,
 (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inventory_movements' AND sql LIKE '%removal_kind%') AS column_a,
 (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inventory_check_items' AND sql LIKE '%found_batch_id%') AS column_b,
 (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger') AS rules,
 (SELECT SUM(LENGTH(sql)) FROM sqlite_master WHERE type = 'trigger') AS rules_length,
 (SELECT COUNT(*) FROM inventory_movements) AS movements_total, (SELECT MAX(id) FROM inventory_movements) AS max_movement_id,
 (SELECT COUNT(*) FROM returns) AS returns_total, (SELECT COUNT(*) FROM sales) AS sales_total, (SELECT COUNT(*) FROM products) AS products_total
