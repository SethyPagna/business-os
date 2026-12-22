-- f29-ic-census: read-only census for the Inventory Check product list rebuild (F29). Counts only, no names, ids or customer data.
-- One row of scalar counts (D1 refuses compound SELECTs over 5 terms; this has none):
--   active_branches                 branches with is_active = 1 (decides the no-branch request, which reads every branch)
--   items_unstarted, items_done, items_issue, items_total   inventory_check_items rows by state
--   items_org_differs_creator       items whose session's organization is not its creator's organization (the reader never shows them)
--   items_in_null_org_sessions      items of sessions with no organization
--   items_branch_differs_session    items whose branch differs from their session's branch (the reader never shows them)
--   max_items_product_branch        the most items one product has in one branch (the seek of the newest done/issue item reads at most this many per cohort row)
--   max_finished_product_branch     the same for done/issue items only (what the partial indexes hold)
--   sessions_open, sessions_closed  inventory_check_sessions by status
-- Read cost: the items table is read a few times in full (once per column group), the sessions table by its primary key per item for the three join columns, branches and sessions once.
-- Run it once, not on a schedule.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
SELECT
  (SELECT COUNT(*) FROM branches WHERE is_active = 1) AS active_branches,
  (SELECT COUNT(*) FROM inventory_check_items WHERE state = 'unstarted') AS items_unstarted,
  (SELECT COUNT(*) FROM inventory_check_items WHERE state = 'done') AS items_done,
  (SELECT COUNT(*) FROM inventory_check_items WHERE state = 'issue') AS items_issue,
  (SELECT COUNT(*) FROM inventory_check_items) AS items_total,
  (SELECT COUNT(*) FROM inventory_check_items i JOIN inventory_check_sessions s ON s.id = i.session_id
    WHERE s.organization_id IS NOT (SELECT u.organization_id FROM users u WHERE u.id = s.created_by)) AS items_org_differs_creator,
  (SELECT COUNT(*) FROM inventory_check_items i JOIN inventory_check_sessions s ON s.id = i.session_id WHERE s.organization_id IS NULL) AS items_in_null_org_sessions,
  (SELECT COUNT(*) FROM inventory_check_items i JOIN inventory_check_sessions s ON s.id = i.session_id WHERE i.branch_id <> s.branch_id) AS items_branch_differs_session,
  (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM inventory_check_items GROUP BY product_id, branch_id)) AS max_items_product_branch,
  (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM inventory_check_items WHERE state IN ('done', 'issue') GROUP BY product_id, branch_id)) AS max_finished_product_branch,
  (SELECT COUNT(*) FROM inventory_check_sessions WHERE status = 'open') AS sessions_open,
  (SELECT COUNT(*) FROM inventory_check_sessions WHERE status = 'closed') AS sessions_closed
