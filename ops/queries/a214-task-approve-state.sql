-- a214-task-approve-state: read-only. Why does a count task offer Approve or not? One row per count task issued since 1 Dec 2026.
-- Figures and flags only: no names, no account ids, no product names, no free text.
--   task_no, status, approval_state   the task row as the board reads it (approval_state NULL = not waiting yet)
--   countable, not_counted            products of the task that can be counted, and of them those without a final count since the task was issued
--   counted_by_issuer                 products whose newest final count was made by the account that issued the task (the own-count rule)
--   issuer_submissions                submitted counts that name the task, made by the account that issued it
--   submissions, open_pickups         all submitted counts naming the task; pickups still open
--   last_count_at, waiting_at, closed_at
--   other_admins                      active administrators besides the issuer
-- ops:min-rows 0
-- ops:max-rows 40
-- ops:max-rows-read 60000
WITH task AS (
  SELECT s.* FROM inventory_check_sessions s
  WHERE json_extract(s.scope_json, '$.membership') = 'task' AND s.started_at >= '2026-12-01'
), line AS (
  SELECT t.id AS task_id, t.created_by AS issuer,
    (SELECT x.updated_by FROM inventory_check_items x JOIN inventory_check_sessions xs ON xs.id = x.session_id
      WHERE x.product_id = i.product_id AND x.branch_id = t.branch_id AND x.updated_at >= t.started_at AND x.state IN ('done', 'issue')
        AND xs.status = 'closed' AND xs.branch_id = x.branch_id AND xs.organization_id IS t.organization_id
        AND json_extract(xs.scope_json, '$.membership') IS NOT 'stock_set_undo' AND json_extract(xs.scope_json, '$.restore') IS NOT 1
      ORDER BY x.updated_at DESC LIMIT 1) AS counter,
    (SELECT MAX(x.updated_at) FROM inventory_check_items x JOIN inventory_check_sessions xs ON xs.id = x.session_id
      WHERE x.product_id = i.product_id AND x.branch_id = t.branch_id AND x.updated_at >= t.started_at AND x.state IN ('done', 'issue') AND xs.status = 'closed') AS counted_at
  FROM task t JOIN inventory_check_items i ON i.session_id = t.id JOIN products p ON p.id = i.product_id
  WHERE p.is_active = 1 AND COALESCE(p.is_group, 0) = 0
)
SELECT t.task_no, t.status, t.approval_state, t.branch_id,
  (SELECT COUNT(*) FROM line l WHERE l.task_id = t.id) AS countable,
  (SELECT COUNT(*) FROM line l WHERE l.task_id = t.id AND l.counter IS NULL) AS not_counted,
  (SELECT COUNT(*) FROM line l WHERE l.task_id = t.id AND l.counter = l.issuer) AS counted_by_issuer,
  (SELECT COUNT(*) FROM inventory_check_sessions s WHERE json_extract(s.scope_json, '$.membership') = 'submission' AND json_extract(s.scope_json, '$.task') = t.id AND s.created_by = t.created_by) AS issuer_submissions,
  (SELECT COUNT(*) FROM inventory_check_sessions s WHERE json_extract(s.scope_json, '$.membership') = 'submission' AND json_extract(s.scope_json, '$.task') = t.id) AS submissions,
  (SELECT COUNT(*) FROM inventory_check_sessions s WHERE json_extract(s.scope_json, '$.membership') = 'pickup' AND json_extract(s.scope_json, '$.task') = t.id AND s.status = 'open') AS open_pickups,
  (SELECT MAX(l.counted_at) FROM line l WHERE l.task_id = t.id) AS last_count_at, t.waiting_at, t.closed_at,
  (SELECT COUNT(*) FROM users u JOIN roles r ON r.id = u.role_id WHERE u.is_active = 1 AND r.code = 'admin' AND u.id <> t.created_by) AS other_admins
FROM task t ORDER BY t.started_at DESC;
