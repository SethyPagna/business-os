-- r45-state: table state before a release (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT (SELECT COUNT(*) FROM inventory_check_approvals) AS approvals,
 (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='returns' AND sql LIKE '%refund_payments%') AS returns_fields,
 0 AS returns_with_parts,
 (SELECT COUNT(*) FROM returns) AS returns_total, (SELECT COUNT(*) FROM sales) AS sales_total,
 (SELECT MAX(id) FROM inventory_movements) AS max_movement_id
