-- old-sales-stock-mark-census: the old-system sales and their "outside the stock ledger" mark (sales.stock_skipped), before and after
-- migration 0337_old_sales_stock_skipped.sql. Counts only, one row: no name, receipt, phone or id leaves the database. Read only.
--
-- "Old-system sale": it has a legacy receipt number, a 'sales-import:' or 'legacy-sale:' key, or a note that starts with 'Legacy import'.
-- "Not taken": an unmarked old-system sale with no 'sale' stock movement. "In doubt": cancelled, units already given back, a line still
-- holding a received date, a held-stock line, an exchange sale, or a sale priced by the till.
--
--   f07_unmarked                 not taken: the audit's count
--   to_mark                      not taken and not in doubt: what 0337 marks
--   f07_app_import               not taken, from the sales import (0235 should have left 0)
--   f07_august_script            not taken, 'legacy-sale:' key
--   f07_september_script         not taken, 'Legacy import' note
--   f07_old_receipt_only         not taken, only a legacy receipt number
--   f07_cancelled                not taken but cancelled
--   f07_gave_back                not taken but units already given back
--   f07_holds_dates              not taken but a line still holds a received date
--   f07_made_by_till             not taken but a held-stock line, an exchange or a till-priced sale
--   f07_no_line_can_move         not taken and no line has both a product and a branch
--   f07_units_a_cancel_would_add units on the branch lines of the not-taken, not-cancelled sales
--   to_mark_money_to_read        to_mark sales that carry a calculated total or a rounding adjustment (read them against the money rule first)
--   unmarked_with_sale_movement          unmarked old-system sales with a 'sale' movement: 0337 leaves them
--   unmarked_only_old_system_movement    of those, only movements named 'Old-system sale'
--   unmarked_part_or_all_taken_by_app    of those, at least one movement made by the app
--   marked_by_0337               sales carrying 0337's signature
--   sep23_repair_applied         history rows of the September subtotal repair, which refuses a marked sale: apply it first
--
-- Rows read: one pass over sales, then index lookups for each unmarked old-system sale only.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 100000
WITH f AS MATERIALIZED (
  SELECT s.id, COALESCE(s.sale_status, 'completed') AS st, COALESCE(s.stock_skipped, 0) AS mark, s.stock_skipped_by_name AS by_name,
    CASE WHEN COALESCE(s.client_request_id, '') LIKE 'sales-import:%' THEN 'app_import'
      WHEN COALESCE(s.client_request_id, '') LIKE 'legacy-sale:%' THEN 'august_script'
      WHEN COALESCE(s.notes, '') LIKE 'Legacy import%' THEN 'september_script'
      WHEN COALESCE(s.legacy_receipt_number, '') <> '' THEN 'old_receipt_only' END AS kind,
    s.source_return_id IS NOT NULL AS exchange, COALESCE(s.money_precision_version, 0) = 1 AS till_priced,
    s.calculated_total_usd IS NOT NULL OR s.rounding_adjustment_usd <> 0 AS money_look
  FROM sales s
  WHERE COALESCE(s.legacy_receipt_number, '') <> '' OR COALESCE(s.client_request_id, '') LIKE 'sales-import:%'
    OR COALESCE(s.client_request_id, '') LIKE 'legacy-sale:%' OR COALESCE(s.notes, '') LIKE 'Legacy import%'
), u AS MATERIALIZED (
  SELECT *, (st = 'cancelled' OR gave_back OR holds_dates OR held_line OR exchange OR till_priced) AS doubt FROM (
  SELECT s.*,
    EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = s.id AND m.movement_type = 'sale') AS took,
    EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = s.id AND m.movement_type = 'sale' AND COALESCE(m.reason, '') NOT LIKE 'Old-system sale%') AS took_by_app,
    EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = s.id AND m.movement_type = 'return'
      AND m.product_id IN (SELECT si.product_id FROM sale_items si WHERE si.sale_id = s.id)
      AND NOT (COALESCE(m.reason, '') LIKE 'Return: %' OR COALESCE(m.reason, '') LIKE 'Return #%'
        OR COALESCE(m.reason, '') IN ('Apply grouped return status', 'Undo grouped return status'))) AS gave_back,
    EXISTS (SELECT 1 FROM sale_items si JOIN sale_item_batch_allocations a ON a.sale_item_id = si.id WHERE si.sale_id = s.id AND a.quantity > COALESCE(a.released_quantity, 0)) AS holds_dates,
    EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id AND si.damaged_lot_id IS NOT NULL) AS held_line,
    EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id AND si.product_id IS NOT NULL AND si.branch_id IS NOT NULL) AS can_move,
    (SELECT COALESCE(SUM(si.quantity), 0) FROM sale_items si WHERE si.sale_id = s.id AND si.product_id IS NOT NULL AND si.branch_id IS NOT NULL) AS units
  FROM f AS s WHERE s.mark = 0)
)
SELECT
  (SELECT COUNT(*) FROM u WHERE NOT took) AS f07_unmarked,
  (SELECT COUNT(*) FROM u WHERE NOT took AND NOT doubt) AS to_mark,
  (SELECT COUNT(*) FROM u WHERE NOT took AND kind = 'app_import') AS f07_app_import,
  (SELECT COUNT(*) FROM u WHERE NOT took AND kind = 'august_script') AS f07_august_script,
  (SELECT COUNT(*) FROM u WHERE NOT took AND kind = 'september_script') AS f07_september_script,
  (SELECT COUNT(*) FROM u WHERE NOT took AND kind = 'old_receipt_only') AS f07_old_receipt_only,
  (SELECT COUNT(*) FROM u WHERE NOT took AND st = 'cancelled') AS f07_cancelled,
  (SELECT COUNT(*) FROM u WHERE NOT took AND gave_back) AS f07_gave_back,
  (SELECT COUNT(*) FROM u WHERE NOT took AND holds_dates) AS f07_holds_dates,
  (SELECT COUNT(*) FROM u WHERE NOT took AND (held_line OR exchange OR till_priced)) AS f07_made_by_till,
  (SELECT COUNT(*) FROM u WHERE NOT took AND NOT can_move) AS f07_no_line_can_move,
  (SELECT COALESCE(SUM(units), 0) FROM u WHERE NOT took AND st <> 'cancelled') AS f07_units_a_cancel_would_add,
  (SELECT COUNT(*) FROM u WHERE NOT took AND NOT doubt AND money_look) AS to_mark_money_to_read,
  (SELECT COUNT(*) FROM u WHERE took) AS unmarked_with_sale_movement,
  (SELECT COUNT(*) FROM u WHERE took AND NOT took_by_app) AS unmarked_only_old_system_movement,
  (SELECT COUNT(*) FROM u WHERE took_by_app) AS unmarked_part_or_all_taken_by_app,
  (SELECT COUNT(*) FROM f WHERE by_name = 'migration:0337_old_sales_stock_skipped') AS marked_by_0337,
  (SELECT COUNT(*) FROM action_history WHERE entity = 'sep23_subtotal_repair') AS sep23_repair_applied
