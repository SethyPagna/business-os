-- undone-stock-in-other-branch-census: stock-in sessions that were undone at least once, and how many of them held stock of the same products at a branch the session did not name (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
WITH undone AS (
  SELECT o.id AS id, o.generation AS generation, s.payload_json AS payload
  FROM stock_session_operations o JOIN undo_snapshots s ON s.id = o.snapshot_id
  WHERE o.generation > 0
), other AS (
  SELECT u.id AS id, u.generation AS generation, CAST(json_extract(r.value, '$.quantity') AS REAL) AS quantity
  FROM undone u, json_each(u.payload, '$.after.branchStock') r
  WHERE CAST(json_extract(r.value, '$.quantity') AS REAL) > 0
    AND NOT EXISTS (SELECT 1 FROM stock_session_members m WHERE m.operation_id = u.id
      AND m.product_id = json_extract(r.value, '$.product_id') AND m.branch_id = json_extract(r.value, '$.branch_id'))
)
SELECT (SELECT COUNT(*) FROM stock_session_operations) AS sessions,
       (SELECT COUNT(*) FROM undone) AS undone_sessions,
       (SELECT COUNT(DISTINCT id) FROM other) AS undone_with_other_branch_stock,
       (SELECT COUNT(DISTINCT id) FROM other WHERE generation % 2 = 1) AS still_undone,
       (SELECT COUNT(*) FROM other) AS other_branch_rows,
       (SELECT COALESCE(SUM(quantity), 0) FROM other WHERE generation % 2 = 1) AS units_still_undone,
       (SELECT COUNT(*) FROM branches WHERE is_active = 1) AS active_branches;
