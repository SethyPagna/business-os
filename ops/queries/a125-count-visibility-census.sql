-- a125-count-visibility-census: why one account does not see the count tasks and counts of another (owner report, 10 Dec 2026).
-- Counts only: no names, no user ids, no organisation ids, no branch ids, no product names, no free text. One row.
-- The Inventory check readers fence every row by the VIEWER's organisation (`organization_id IS @organization`) and, for the board, by the
-- branch on screen. This census measures how many accounts and count rows sit on each side of those fences.
--
-- ACCOUNTS (active, not deleted)
--   users_active, users_org_null, users_distinct_orgs        accounts, those with no organisation, distinct organisations among the rest
--   admins_active, admins_org_null, admins_distinct_orgs     the same for accounts whose role code is admin
-- COUNT ROWS (inventory_check_sessions)
--   sessions_total, sessions_org_null, sessions_distinct_orgs
--   tasks_total, tasks_open, tasks_org_null, tasks_distinct_orgs, tasks_distinct_branches
--   pickups_total, submissions_total, other_sessions_total   rows by kind (other = ordinary counts, observations, Set rows)
--   sessions_org_differs_from_creator, tasks_org_differs_from_creator   rows whose organisation is not their creator's organisation of today
--   sessions_creator_missing                                 rows whose creator account no longer exists
--   sessions_distinct_creators, sessions_distinct_branches
--   sessions_last_30_days, creators_last_30_days, branches_last_30_days
-- WHO SEES WHAT (pairs of one active account and one row)
--   user_task_pairs, user_task_pairs_hidden_by_org, admin_task_pairs_hidden_by_org
--   admin_recent_session_pairs, admin_recent_session_pairs_hidden_by_org   admins x non-task rows of the last 30 days
-- BRANCHES
--   branches_total, branches_active
-- Rows read (estimate): the users, roles and branches tables once, the count sessions table once, and the pairs (accounts x tasks, admins x
-- 30 days of count rows). With a few thousand count rows that is under 20,000.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 80000
WITH
au AS MATERIALIZED (
  SELECT u.id AS id, u.organization_id AS org, (lower(trim(COALESCE(r.code, ''))) = 'admin') AS adm
  FROM users u LEFT JOIN roles r ON r.id = u.role_id
  WHERE u.deleted_at IS NULL AND COALESCE(u.is_active, 0) = 1
),
s AS MATERIALIZED (
  SELECT x.organization_id AS org, x.branch_id AS branch_id, x.status AS status, x.created_by AS created_by,
         (x.started_at >= datetime('now', '-30 days')) AS recent,
         COALESCE(json_extract(x.scope_json, '$.membership'), 'none') AS kind,
         cu.organization_id AS creator_org, (cu.id IS NULL) AS creator_missing
  FROM inventory_check_sessions x LEFT JOIN users cu ON cu.id = x.created_by
),
ua AS (
  SELECT COUNT(*) AS users_active, COALESCE(SUM(org IS NULL), 0) AS users_org_null, COUNT(DISTINCT org) AS users_distinct_orgs,
         COALESCE(SUM(adm), 0) AS admins_active, COALESCE(SUM(adm AND org IS NULL), 0) AS admins_org_null,
         COUNT(DISTINCT CASE WHEN adm THEN org END) AS admins_distinct_orgs
  FROM au
),
sa AS (
  SELECT COUNT(*) AS sessions_total, COALESCE(SUM(org IS NULL), 0) AS sessions_org_null, COUNT(DISTINCT org) AS sessions_distinct_orgs,
         COALESCE(SUM(kind = 'task'), 0) AS tasks_total, COALESCE(SUM(kind = 'task' AND status = 'open'), 0) AS tasks_open,
         COALESCE(SUM(kind = 'task' AND org IS NULL), 0) AS tasks_org_null,
         COUNT(DISTINCT CASE WHEN kind = 'task' THEN org END) AS tasks_distinct_orgs,
         COUNT(DISTINCT CASE WHEN kind = 'task' THEN branch_id END) AS tasks_distinct_branches,
         COALESCE(SUM(kind = 'pickup'), 0) AS pickups_total, COALESCE(SUM(kind = 'submission'), 0) AS submissions_total,
         COALESCE(SUM(kind NOT IN ('task', 'pickup', 'submission')), 0) AS other_sessions_total,
         COALESCE(SUM(NOT creator_missing AND org IS NOT creator_org), 0) AS sessions_org_differs_from_creator,
         COALESCE(SUM(kind = 'task' AND NOT creator_missing AND org IS NOT creator_org), 0) AS tasks_org_differs_from_creator,
         COALESCE(SUM(creator_missing), 0) AS sessions_creator_missing,
         COUNT(DISTINCT created_by) AS sessions_distinct_creators, COUNT(DISTINCT branch_id) AS sessions_distinct_branches,
         COALESCE(SUM(recent), 0) AS sessions_last_30_days,
         COUNT(DISTINCT CASE WHEN recent THEN created_by END) AS creators_last_30_days,
         COUNT(DISTINCT CASE WHEN recent THEN branch_id END) AS branches_last_30_days
  FROM s
),
pt AS (
  SELECT COUNT(*) AS user_task_pairs, COALESCE(SUM(s.org IS NOT au.org), 0) AS user_task_pairs_hidden_by_org,
         COALESCE(SUM(au.adm AND s.org IS NOT au.org), 0) AS admin_task_pairs_hidden_by_org
  FROM au CROSS JOIN s WHERE s.kind = 'task'
),
ps AS (
  SELECT COUNT(*) AS admin_recent_session_pairs, COALESCE(SUM(s.org IS NOT au.org), 0) AS admin_recent_session_pairs_hidden_by_org
  FROM au CROSS JOIN s WHERE au.adm AND s.kind <> 'task' AND s.recent
),
br AS (SELECT COUNT(*) AS branches_total, COALESCE(SUM(COALESCE(is_active, 0) = 1), 0) AS branches_active FROM branches)
SELECT ua.*, sa.*, pt.*, ps.*, br.* FROM ua CROSS JOIN sa CROSS JOIN pt CROSS JOIN ps CROSS JOIN br;
