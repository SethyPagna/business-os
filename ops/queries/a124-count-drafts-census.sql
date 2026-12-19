-- a124-count-drafts-census: before the release that makes an unsubmitted count (an item in a session that is not closed) invisible on every list. Counts only: no names, no ids. One row.
-- It answers: do unsubmitted counts exist today, how many products would read differently after the release, and do records made by a Set point at an unsubmitted or missing count.
-- SESSIONS
--   sessions_total, sessions_open                         all count sessions, those not closed
--   open_tasks, open_pickups, open_other                  the open ones by kind (a task, a task pickup, anything else: an old-style count in progress)
--   counts_waiting                                        closed counts (not tasks) that wait for approval
--   set_records, set_undo_records                         records a Set made when it closed a difference, and records its Undo made
-- COUNTED ITEMS (state done or issue)
--   open_other_with_counts, open_pickups_with_counts, open_tasks_with_counts    open sessions of each kind that hold at least one counted item
--   draft_items, draft_issue_items                        counted items in open sessions, and those of them marked as a difference
--   oldest_draft_started                                  the day the oldest open session holding a counted item was started (a date, or null)
--   products_counted                                      product and branch pairs with at least one counted item
--   products_latest_in_draft                              of those, the pairs whose newest counted item is in an open session: these read differently after the release
-- SET RECORDS AND WHAT THEY POINT AT
--   set_pointers                                          sessions that name another session (closes or reopens)
--   set_records_of_open_session                           those that point at a session that is not closed
--   set_records_of_missing_session                        those that point at a session that does not exist
-- Rows read (estimate): the count sessions table twice, the counted items once with one session lookup each, one session lookup per Set record.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 60000
WITH
sess AS (
  SELECT COUNT(*) AS sessions_total,
         COALESCE(SUM(status = 'open'), 0) AS sessions_open,
         COALESCE(SUM(status = 'open' AND json_extract(scope_json, '$.membership') = 'task'), 0) AS open_tasks,
         COALESCE(SUM(status = 'open' AND json_extract(scope_json, '$.membership') = 'pickup'), 0) AS open_pickups,
         COALESCE(SUM(status = 'open' AND COALESCE(json_extract(scope_json, '$.membership'), '') NOT IN ('task', 'pickup')), 0) AS open_other,
         COALESCE(SUM(status = 'closed' AND approval_state = 'waiting' AND COALESCE(json_extract(scope_json, '$.membership'), '') <> 'task'), 0) AS counts_waiting,
         COALESCE(SUM(json_extract(scope_json, '$.membership') = 'stock_set'), 0) AS set_records,
         COALESCE(SUM(json_extract(scope_json, '$.membership') = 'stock_set_undo'), 0) AS set_undo_records
  FROM inventory_check_sessions
),
counted AS (
  SELECT i.state AS state, s.id AS session_id, s.status AS status, COALESCE(json_extract(s.scope_json, '$.membership'), '') AS kind, s.started_at AS started_at,
         ROW_NUMBER() OVER (PARTITION BY i.product_id, i.branch_id ORDER BY i.updated_at DESC, i.session_id DESC) AS rn
  FROM inventory_check_items i JOIN inventory_check_sessions s ON s.id = i.session_id AND s.branch_id = i.branch_id
  WHERE i.state IN ('done', 'issue')
),
drafts AS (
  SELECT COUNT(DISTINCT CASE WHEN status = 'open' AND kind NOT IN ('task', 'pickup') THEN session_id END) AS open_other_with_counts,
         COUNT(DISTINCT CASE WHEN status = 'open' AND kind = 'pickup' THEN session_id END) AS open_pickups_with_counts,
         COUNT(DISTINCT CASE WHEN status = 'open' AND kind = 'task' THEN session_id END) AS open_tasks_with_counts,
         COALESCE(SUM(status = 'open'), 0) AS draft_items,
         COALESCE(SUM(status = 'open' AND state = 'issue'), 0) AS draft_issue_items,
         substr(MIN(CASE WHEN status = 'open' THEN started_at END), 1, 10) AS oldest_draft_started,
         COALESCE(SUM(rn = 1), 0) AS products_counted,
         COALESCE(SUM(rn = 1 AND status = 'open'), 0) AS products_latest_in_draft
  FROM counted
),
ptr AS (
  SELECT COUNT(*) AS set_pointers,
         COALESCE(SUM(t.status = 'open'), 0) AS set_records_of_open_session,
         COALESCE(SUM(t.id IS NULL), 0) AS set_records_of_missing_session
  FROM inventory_check_sessions s
  LEFT JOIN inventory_check_sessions t ON t.id = COALESCE(json_extract(s.scope_json, '$.closes'), json_extract(s.scope_json, '$.reopens'))
  WHERE COALESCE(json_extract(s.scope_json, '$.closes'), json_extract(s.scope_json, '$.reopens')) IS NOT NULL
)
SELECT sess.*, drafts.*, ptr.* FROM sess CROSS JOIN drafts CROSS JOIN ptr;
