-- 0332: two partial indexes on the finished check items, so the Inventory Check list reads each product's newest done/issue line by seek.
--
-- The list needs one fact per cohort product: the newest line in state done or issue (state and updated_at) in the scope. Without these indexes it reads every item of every session of the organization
-- and sorts them (about 14 rows per item per page), so one page grows without bound with the number of items. With them an unchecked product costs 0 rows and a checked one 2 to 4, whatever its number of lines.
--   inventory_check_items_done_pb: (product_id, branch_id, updated_at, session_id, state), the seek of a request with a branch.
--   inventory_check_items_done_p: (product_id, updated_at, session_id, branch_id, state), the seek of a request with no branch (it walks the product's lines newest first, branch tested from the index).
-- Both hold only state IN ('done','issue'): an unstarted line never touches them, so creating a session of 100 lines writes nothing extra. Both cover the seek (no table read).
--
-- PRE:  inventory_check_items has product_id, branch_id, updated_at, session_id and state, and neither index exists yet (or both do: the file is idempotent).
-- POST: both indexes exist on inventory_check_items with exactly these columns and this WHERE. No table, trigger or row changes.
-- Cost: one index entry per finished line per index (production holds about 20 lines: the build is instant). Each write that makes a line done or issue writes one more row per index (3 -> 5 for unstarted -> done), a write that returns it to unstarted deletes both entries.
-- Append-only, LF-only, rowid kept, generic (no client data). Rollback-safe: the previous Worker never names either index and runs unchanged on the new schema. This migration must be applied BEFORE a Worker that says INDEXED BY either name.
-- Pinned by scripts/test-migration-0332-inventory-check-items-done-indexes-pure.cjs.
-- RECOVERY: schema only, nothing to restore. Full undo: DROP INDEX IF EXISTS inventory_check_items_done_pb; DROP INDEX IF EXISTS inventory_check_items_done_p;
--   Not recorded in d1_migrations (a partial apply): rerun migrations apply, the statements are IF NOT EXISTS. Recorded but an index is missing: run the CREATE INDEX line of that index below by hand; do not rerun the file.

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_check_items') WHERE name IN ('product_id','branch_id','updated_at','session_id','state')) = 5
THEN 1 ELSE json_extract('[]','$[inventory_check_items_done_indexes_0332_pre_columns]') END;

CREATE INDEX IF NOT EXISTS inventory_check_items_done_pb ON inventory_check_items(product_id, branch_id, updated_at, session_id, state) WHERE state IN ('done','issue');

CREATE INDEX IF NOT EXISTS inventory_check_items_done_p ON inventory_check_items(product_id, updated_at, session_id, branch_id, state) WHERE state IN ('done','issue');

SELECT CASE WHEN (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('inventory_check_items_done_pb','inventory_check_items_done_p') AND tbl_name = 'inventory_check_items'
  AND sql LIKE '%WHERE state IN (''done'',''issue'')') = 2
  AND (SELECT group_concat(name, ',') FROM (SELECT name FROM pragma_index_xinfo('inventory_check_items_done_pb') WHERE key = 1 ORDER BY seqno)) = 'product_id,branch_id,updated_at,session_id,state'
  AND (SELECT group_concat(name, ',') FROM (SELECT name FROM pragma_index_xinfo('inventory_check_items_done_p') WHERE key = 1 ORDER BY seqno)) = 'product_id,updated_at,session_id,branch_id,state'
THEN 1 ELSE json_extract('[]','$[inventory_check_items_done_indexes_0332_post_indexes]') END;
