-- 0337: mark the old-system sales that 0235 left out as outside the stock ledger (sales.stock_skipped = 1).
-- Why: the app never took units for these sales. Without the mark, a cancel or a lowered line adds units that never left. The mark is the only thing the stock rules read (lib/saleTransitions.ts, lib/saleAmendments.ts).
-- Which: 0235 marked only the sales import's own key ('sales-import:'). This file marks the other old-system signs too: a legacy receipt number, a 'legacy-sale:' key, or a note that starts with 'Legacy import'.
-- Left alone on purpose, because the mark could be wrong for them: a sale with a 'sale' stock movement, a sale whose units were already given back, a line still holding a received date, a held-stock line, a cancelled sale, an exchange sale, a sale priced by the till (money_precision_version 1).
-- Changes no quantity, no movement, no date and no money. Each marked sale's write revision goes up by one (trigger, 0120), so an Undo saved before this file is refused as changed. updated_at is left as it is.
-- Safe to run twice: a marked sale is not selected again. A database with no old-system sale is unchanged. No table, no index, no ANALYZE. Append-only, LF-only.
-- PRE and POST: ops/queries/old-sales-stock-mark-census.sql, before and after. The UPDATE is one statement, so it applies whole or not at all; a sale the 0161 money trigger refuses stops it with nothing marked.
-- Recovery: clear the mark only where the sale has not changed since (a marked sale cancelled later moved nothing, and restoring it unmarked would take units):
--   UPDATE sales SET stock_skipped = 0, stock_skipped_at = NULL, stock_skipped_by_name = NULL
--   WHERE stock_skipped_by_name = 'migration:0337_old_sales_stock_skipped' AND COALESCE(sale_status, 'completed') <> 'cancelled' AND datetime(updated_at) <= datetime(stock_skipped_at);

UPDATE sales SET
  stock_skipped = 1,
  stock_skipped_at = CURRENT_TIMESTAMP,
  stock_skipped_by_name = 'migration:0337_old_sales_stock_skipped'
WHERE COALESCE(stock_skipped, 0) = 0
  AND (COALESCE(legacy_receipt_number, '') <> ''
    OR COALESCE(client_request_id, '') LIKE 'sales-import:%'
    OR COALESCE(client_request_id, '') LIKE 'legacy-sale:%'
    OR COALESCE(notes, '') LIKE 'Legacy import%')
  AND COALESCE(sale_status, 'completed') <> 'cancelled'
  AND source_return_id IS NULL
  AND COALESCE(money_precision_version, 0) = 0
  AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = sales.id AND m.movement_type = 'sale')
  AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.reference_id = sales.id AND m.movement_type = 'return'
    AND m.product_id IN (SELECT si.product_id FROM sale_items si WHERE si.sale_id = sales.id)
    AND NOT (COALESCE(m.reason, '') LIKE 'Return: %' OR COALESCE(m.reason, '') LIKE 'Return #%'
      OR COALESCE(m.reason, '') IN ('Apply grouped return status', 'Undo grouped return status')))
  AND NOT EXISTS (SELECT 1 FROM sale_items si JOIN sale_item_batch_allocations a ON a.sale_item_id = si.id
    WHERE si.sale_id = sales.id AND a.quantity > COALESCE(a.released_quantity, 0))
  AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = sales.id AND si.damaged_lot_id IS NOT NULL);

SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM sales s JOIN inventory_movements m ON m.reference_id = s.id AND m.movement_type = 'sale'
  WHERE s.stock_skipped_by_name = 'migration:0337_old_sales_stock_skipped' AND datetime(m.created_at) <= datetime(s.stock_skipped_at)
) THEN 1 ELSE json_extract('[]','$[old_sales_stock_skipped_0337_post]') END;
