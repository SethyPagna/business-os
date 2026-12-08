-- a106-census: read-only census of count tasks and of who can see, count, issue and approve them (a106scope, 4 Dec 2026).
-- Counts and flags only: no names, no user ids, no product names, no free text. One row per role CODE (a system code; a role with no code is grouped as 'custom').
-- Users are judged as lib/permissions.ts and lib/inventoryCheckAccess.ts judge them: a key's value is the user's own when the user's JSON has the key (even false), else the role's;
-- an administrator is the role code admin or a merged `all` of true; a section is held only by the literal true; an action key narrows only on the literal false.
-- Only ACTIVE, not deleted users are counted. The task columns are the same on every row (they are not per role).
--
-- ROLE COLUMNS (per role code)
--   roles_in_group              roles carrying this code
--   role_grants_inventory_checks  roles whose own JSON grants the Inventory check page (inventory_checks true)
--   role_blocks_check / role_blocks_tasks  roles whose JSON sets inventory_checks:check / inventory_checks:tasks to false
--   role_grants_issue / role_grants_approve  roles granting inventory_check_issue / inventory_check_approve (literal true)
--   users_active                active users holding the role
--   users_admin                 of them, administrators (role admin or merged all)
--   users_can_view              of them, can open the Inventory check page (canView)
--   users_can_check             of them, can count (canCheck)
--   users_can_work_tasks        of them, can see and pick up tasks today (canWorkInventoryCountTasks)
--   users_view_not_tasks        of them, can open the page but get NO Tasks section today (the gap the owner reported)
--   users_can_issue             of them, can issue and close tasks (canIssueInventoryCountTasks)
--   users_can_approve           of them, can approve counts (canApproveInventoryCounts: view, stock field, extra)
--   users_own_adds_issue / users_own_adds_approve  users whose OWN grants add issue / approve beyond their role (non-admin)
-- TASK COLUMNS (whole system)
--   tasks_open, tasks_closed            count tasks by state
--   tasks_open_picked / tasks_open_unpicked  open tasks with / without an open pickup
--   branches_with_open_tasks, max_open_tasks_in_a_branch
--   closed_tasks_hidden_by_cap          closed tasks the board never lists (it lists the 5 newest closed per branch)
--   open_tasks_on_inactive_branch
--   issuers_distinct, pickers_distinct  distinct accounts that issued tasks / made pickups
--   tasks_issued_by_non_admin           tasks whose issuer is today a non-admin role
--   tasks_issuer_inactive               tasks whose issuer is now inactive or deleted
--   tasks_with_pickup, tasks_with_2plus_pickups, max_pickups_per_task    pickup sessions per task (hand-backs and re-pickups add rows)
--   tasks_with_submission, tasks_with_2plus_submissions, max_submissions_per_task   Submit presses per task (part-way submits add rows)
--   max_count_session_rows_per_task     the most rows ONE task adds to the Count sessions list (pickups + submissions); the Tasks list always draws it once
--   count_session_rows_from_tasks       all pickup and submission rows that name a task
--   max_items_in_a_task                 the most products one task holds
--   approvals_total, approvals_pending  rows of the count approval table (expected 0 while ic_fix_stock is off)
-- Rows read (estimate): about three times the number of count session rows (one covering index scan of kind and task, one of the task board index, the open-pickup index), plus the items of the tasks
-- (at most the plan cap of products per task) and the roles and users tables. With a few thousand sessions that is under 20,000; the ceiling below leaves headroom. The Free day is 5,000,000.
-- ops:min-rows 1
-- ops:max-rows 20
-- ops:max-rows-read 60000
WITH
rr AS (
  SELECT r.id AS rid,
         CASE WHEN trim(COALESCE(r.code, '')) = '' THEN 'custom' ELSE lower(trim(r.code)) END AS code,
         CASE WHEN json_valid(r.permissions) THEN r.permissions END AS rp
  FROM roles r
),
gr AS (
  SELECT code,
         COUNT(*) AS roles_in_group,
         SUM(COALESCE(json_type(rp, '$.inventory_checks') = 'true', 0)) AS role_grants_inventory_checks,
         SUM(COALESCE(json_type(rp, '$."inventory_checks:check"') = 'false', 0)) AS role_blocks_check,
         SUM(COALESCE(json_type(rp, '$."inventory_checks:tasks"') = 'false', 0)) AS role_blocks_tasks,
         SUM(COALESCE(json_type(rp, '$.inventory_check_issue') = 'true', 0)) AS role_grants_issue,
         SUM(COALESCE(json_type(rp, '$.inventory_check_approve') = 'true', 0)) AS role_grants_approve
  FROM rr GROUP BY code
),
ub AS (
  SELECT rr.code AS code, rr.rp AS rp, CASE WHEN json_valid(u.permissions) THEN u.permissions END AS own
  FROM users u JOIN rr ON rr.rid = u.role_id
  WHERE u.deleted_at IS NULL AND COALESCE(u.is_active, 0) = 1
),
um AS (
  SELECT code, rp, own,
    (code = 'admin' OR COALESCE(json_type(own, '$.all'), json_type(rp, '$.all'), '') = 'true') AS adm,
    (COALESCE(json_type(own, '$.inventory_checks'), json_type(rp, '$.inventory_checks'), '') = 'true') AS ic,
    (COALESCE(json_type(own, '$."inventory_checks:view"'), json_type(rp, '$."inventory_checks:view"'), '') = 'false') AS nview,
    (COALESCE(json_type(own, '$."inventory_checks:check"'), json_type(rp, '$."inventory_checks:check"'), '') = 'false') AS nchk,
    (COALESCE(json_type(own, '$."inventory_checks:tasks"'), json_type(rp, '$."inventory_checks:tasks"'), '') = 'false') AS ntsk,
    (COALESCE(json_type(own, '$.inventory_check_issue'), json_type(rp, '$.inventory_check_issue'), '') = 'true') AS gi,
    (COALESCE(json_type(own, '$.inventory_check_approve'), json_type(rp, '$.inventory_check_approve'), '') = 'true') AS ga,
    (COALESCE(json_type(own, '$.inventory_check_show_stock'), json_type(rp, '$.inventory_check_show_stock'), '') = 'true') AS gs,
    (COALESCE(json_type(own, '$.inventory_check_issue'), '') = 'true' AND COALESCE(json_type(rp, '$.inventory_check_issue'), '') <> 'true') AS oi,
    (COALESCE(json_type(own, '$.inventory_check_approve'), '') = 'true' AND COALESCE(json_type(rp, '$.inventory_check_approve'), '') <> 'true') AS oa
  FROM ub
),
uv AS (SELECT code, adm, gi, ga, gs, oi, oa, nchk, ntsk, (adm OR (ic AND NOT nview)) AS v FROM um),
uc AS (SELECT code, adm, gi, ga, gs, oi, oa, ntsk, v, (v AND (adm OR NOT nchk)) AS c FROM uv),
ut AS (SELECT code, adm, oi, oa, v, c,
         (c AND (adm OR NOT ntsk)) AS t,
         (c AND (adm OR gi)) AS i,
         (v AND (adm OR (gs AND ga))) AS a
       FROM uc),
ua AS (
  SELECT code,
         COUNT(*) AS users_active,
         SUM(adm) AS users_admin,
         SUM(v) AS users_can_view,
         SUM(c) AS users_can_check,
         SUM(t) AS users_can_work_tasks,
         SUM(v AND NOT t) AS users_view_not_tasks,
         SUM(i) AS users_can_issue,
         SUM(a) AS users_can_approve,
         SUM(NOT adm AND oi) AS users_own_adds_issue,
         SUM(NOT adm AND oa) AS users_own_adds_approve
  FROM ut GROUP BY code
),
tk AS (
  SELECT s.id AS id, s.branch_id AS branch_id, s.status AS status, s.created_by AS created_by
  FROM inventory_check_sessions s INDEXED BY inventory_check_sessions_task_board
  WHERE json_extract(s.scope_json, '$.membership') = 'task'
),
tc AS (
  SELECT json_extract(s.scope_json, '$.task') AS task,
         SUM(json_extract(s.scope_json, '$.membership') = 'pickup') AS pk,
         SUM(json_extract(s.scope_json, '$.membership') = 'submission') AS sb
  FROM inventory_check_sessions s
  WHERE json_extract(s.scope_json, '$.membership') IN ('pickup', 'submission') AND json_extract(s.scope_json, '$.task') IS NOT NULL
  GROUP BY json_extract(s.scope_json, '$.task')
),
op AS (
  SELECT DISTINCT json_extract(s.scope_json, '$.task') AS task
  FROM inventory_check_sessions s
  WHERE json_extract(s.scope_json, '$.membership') = 'pickup' AND s.status = 'open'
),
bo AS (SELECT branch_id, COUNT(*) AS n FROM tk WHERE status = 'open' GROUP BY branch_id),
bc AS (SELECT branch_id, COUNT(*) AS n FROM tk WHERE status = 'closed' GROUP BY branch_id),
tn AS (
  SELECT
    (SELECT COUNT(*) FROM tk WHERE status = 'open') AS tasks_open,
    (SELECT COUNT(*) FROM tk WHERE status = 'closed') AS tasks_closed,
    (SELECT COUNT(*) FROM tk WHERE status = 'open' AND id IN (SELECT task FROM op)) AS tasks_open_picked,
    (SELECT COUNT(*) FROM tk WHERE status = 'open' AND id NOT IN (SELECT task FROM op WHERE task IS NOT NULL)) AS tasks_open_unpicked,
    (SELECT COUNT(*) FROM bo) AS branches_with_open_tasks,
    (SELECT COALESCE(MAX(n), 0) FROM bo) AS max_open_tasks_in_a_branch,
    (SELECT COALESCE(SUM(CASE WHEN n > 5 THEN n - 5 ELSE 0 END), 0) FROM bc) AS closed_tasks_hidden_by_cap,
    (SELECT COUNT(*) FROM tk WHERE status = 'open' AND branch_id IN (SELECT id FROM branches WHERE COALESCE(is_active, 0) <> 1)) AS open_tasks_on_inactive_branch,
    (SELECT COUNT(DISTINCT created_by) FROM tk) AS issuers_distinct,
    (SELECT COUNT(DISTINCT s.created_by) FROM inventory_check_sessions s WHERE json_extract(s.scope_json, '$.membership') = 'pickup') AS pickers_distinct,
    (SELECT COUNT(*) FROM tk JOIN users u ON u.id = tk.created_by LEFT JOIN roles r ON r.id = u.role_id WHERE lower(trim(COALESCE(r.code, ''))) <> 'admin') AS tasks_issued_by_non_admin,
    (SELECT COUNT(*) FROM tk LEFT JOIN users u ON u.id = tk.created_by WHERE u.id IS NULL OR u.deleted_at IS NOT NULL OR COALESCE(u.is_active, 0) <> 1) AS tasks_issuer_inactive,
    (SELECT COUNT(*) FROM tc WHERE pk >= 1 AND task IN (SELECT id FROM tk)) AS tasks_with_pickup,
    (SELECT COUNT(*) FROM tc WHERE pk >= 2 AND task IN (SELECT id FROM tk)) AS tasks_with_2plus_pickups,
    (SELECT COALESCE(MAX(pk), 0) FROM tc WHERE task IN (SELECT id FROM tk)) AS max_pickups_per_task,
    (SELECT COUNT(*) FROM tc WHERE sb >= 1 AND task IN (SELECT id FROM tk)) AS tasks_with_submission,
    (SELECT COUNT(*) FROM tc WHERE sb >= 2 AND task IN (SELECT id FROM tk)) AS tasks_with_2plus_submissions,
    (SELECT COALESCE(MAX(sb), 0) FROM tc WHERE task IN (SELECT id FROM tk)) AS max_submissions_per_task,
    (SELECT COALESCE(MAX(pk + sb), 0) FROM tc WHERE task IN (SELECT id FROM tk)) AS max_count_session_rows_per_task,
    (SELECT COALESCE(SUM(pk + sb), 0) FROM tc WHERE task IN (SELECT id FROM tk)) AS count_session_rows_from_tasks,
    (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM inventory_check_items WHERE session_id IN (SELECT id FROM tk) GROUP BY session_id)) AS max_items_in_a_task,
    (SELECT COUNT(*) FROM inventory_check_approvals) AS approvals_total,
    (SELECT COUNT(*) FROM inventory_check_approvals WHERE status = 'pending') AS approvals_pending
)
SELECT gr.code AS role_code, gr.roles_in_group, gr.role_grants_inventory_checks, gr.role_blocks_check, gr.role_blocks_tasks, gr.role_grants_issue, gr.role_grants_approve,
       COALESCE(ua.users_active, 0) AS users_active, COALESCE(ua.users_admin, 0) AS users_admin, COALESCE(ua.users_can_view, 0) AS users_can_view,
       COALESCE(ua.users_can_check, 0) AS users_can_check, COALESCE(ua.users_can_work_tasks, 0) AS users_can_work_tasks, COALESCE(ua.users_view_not_tasks, 0) AS users_view_not_tasks,
       COALESCE(ua.users_can_issue, 0) AS users_can_issue, COALESCE(ua.users_can_approve, 0) AS users_can_approve,
       COALESCE(ua.users_own_adds_issue, 0) AS users_own_adds_issue, COALESCE(ua.users_own_adds_approve, 0) AS users_own_adds_approve,
       tn.*
FROM gr LEFT JOIN ua ON ua.code = gr.code CROSS JOIN tn
ORDER BY gr.code;
