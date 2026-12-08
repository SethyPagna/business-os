-- f29-release-preflight: read-only schema facts a release needs before the Worker ships (F29). Schema names, counts and flags only: no customer data.
-- Run it twice: before the migrations (what production holds today) and after them, before the Worker deploy (indexes_missing must then be empty).
-- One row of scalars (no compound SELECT):
--   indexes_wanted, indexes_present   every index the Worker names with INDEXED BY (a missing one makes its statement fail), and how many of them exist
--   indexes_missing                   their names, space separated; NULL when none is missing
--   tables, indexes, triggers, views  schema object counts by type, to compare with a database built from the repository's migrations at the same level
--   name_key_mismatch                 products whose stored name_key is not lower(trim(name)); the seek page's family cut needs 0
--   migrations_applied, last_migration   the migration ledger
-- Read cost: sqlite_master once, products once, d1_migrations once.
-- Run it once per check, not on a schedule.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 80000
WITH want AS MATERIALIZED (
  SELECT value AS name FROM json_each('["idx_branch_batch_stock_nonzero","idx_products_brand_compact","idx_branch_stock_branch_qty_product_pg","idx_inventory_movements_product_created_pg","idx_inventory_movements_receipt_key","idx_product_batches_invoice_groups","idx_product_batches_supplier_name_key","idx_product_batches_supplier_received","idx_products_name_key_pg","idx_products_parent_pg","idx_products_portal_brands","idx_products_portal_categories","idx_products_portal_letters","idx_return_bulk_members_sale","idx_sale_bulk_members_sale","idx_sale_items_product_branch_sale_pg","idx_sale_items_sale_id_pg","idx_sales_customer_created","idx_shift_sessions_open","idx_undo_product_merge_invalid_json","idx_undo_product_merge_plan_keeper","inventory_check_approvals_pending","inventory_check_items_done_p","inventory_check_items_done_pb","inventory_check_items_product_latest","inventory_check_items_state","inventory_check_sessions_kind_task","inventory_check_sessions_open_task","inventory_check_sessions_task_board"]')
),
have AS MATERIALIZED (
  SELECT name, type FROM sqlite_master
),
chk AS MATERIALIZED (
  SELECT w.name AS name, (SELECT COUNT(*) FROM have h WHERE h.type = 'index' AND h.name = w.name) AS n FROM want w
)
SELECT
  (SELECT COUNT(*) FROM chk) AS indexes_wanted,
  (SELECT COUNT(*) FROM chk WHERE n > 0) AS indexes_present,
  (SELECT group_concat(name, ' ') FROM chk WHERE n = 0) AS indexes_missing,
  (SELECT COUNT(*) FROM have WHERE type = 'table') AS tables,
  (SELECT COUNT(*) FROM have WHERE type = 'index') AS indexes,
  (SELECT COUNT(*) FROM have WHERE type = 'trigger') AS triggers,
  (SELECT COUNT(*) FROM have WHERE type = 'view') AS views,
  (SELECT COUNT(*) FROM products WHERE name_key IS NOT lower(trim(name))) AS name_key_mismatch,
  (SELECT COUNT(*) FROM d1_migrations) AS migrations_applied,
  (SELECT MAX(name) FROM d1_migrations) AS last_migration
