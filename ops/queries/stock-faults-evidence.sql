-- stock-faults-evidence: how far six known ways of saving stock without its date,
-- cost or movement have touched past data, as one row of counts (read-only, no names).
--   undo_clear_movements / _products    units put back by Undo of Set Out of Stock (on that day's date, no cost)
--   undo_clear_dates_still_stocked      of those, dates that hold units now and have no cost
--   import_new_without_movement         dates received by a product import with no add movement (old-system
--                                       imports too: an upper limit)
--   import_snapshot_dates               dates an import made because its file figure was above the branch
--   branch_move_undone                  branch moves sent back by the page's own Undo
--   exchange_cancel_unfinished          exchanges taken back whose cancel never followed
--   stocked_without_any_movement        product-branch rows with units and no movement of the product at all
--   products_without_branch_row / _negative  active products the start-up repair would place next
--   dates_over_branch                   product-branch pairs whose dates hold more than the branch
--   total_not_branches                  products whose total differs from the sum of their branches
--   control_*                           how often the actions above were used at all, so that a zero can be told from
--                                       a text that no longer matches
-- Counts only; values stay in the encrypted file.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
WITH undone AS MATERIALIZED (
  SELECT product_id, batch_id FROM inventory_movements
  WHERE movement_type = 'add' AND reason LIKE 'Undo out-of-stock action%'
),
held AS MATERIALIZED (
  SELECT pb.variant_product_id AS product_id, bbs.branch_id AS branch_id, SUM(bbs.quantity) AS quantity
  FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id = bbs.batch_id
  GROUP BY pb.variant_product_id, bbs.branch_id
),
branches_sum AS MATERIALIZED (
  SELECT product_id, SUM(quantity) AS quantity FROM branch_stock GROUP BY product_id
)
SELECT
  (SELECT COUNT(*) FROM undone) AS undo_clear_movements,
  (SELECT COUNT(DISTINCT product_id) FROM undone) AS undo_clear_products,
  (SELECT COUNT(*) FROM product_batches b WHERE b.id IN (SELECT batch_id FROM undone) AND COALESCE(b.unit_cost_usd, 0) = 0
     AND EXISTS (SELECT 1 FROM branch_batch_stock s WHERE s.batch_id = b.id AND s.quantity > 0)) AS undo_clear_dates_still_stocked,
  (SELECT COUNT(*) FROM product_batches b WHERE b.notes = 'Received via product import' AND COALESCE(b.received_quantity, 0) > 0
     AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.product_id = b.variant_product_id AND m.batch_id = b.id AND m.movement_type = 'add')) AS import_new_without_movement,
  (SELECT COUNT(*) FROM product_batches WHERE notes = 'Stock reconciled from product import snapshot') AS import_snapshot_dates,
  (SELECT COUNT(*) FROM inventory_movements WHERE movement_type = 'transfer_in' AND reason LIKE '%Undo branch move%') AS branch_move_undone,
  (SELECT COUNT(DISTINCT r.id) FROM returns r JOIN returns t ON t.sale_id = r.replacement_sale_id
     WHERE COALESCE(r.status, 'completed') = 'completed' AND COALESCE(t.status, 'completed') = 'completed'
     AND substr(t.client_request_id, 1, length('rtb-' || r.id || '_')) = 'rtb-' || r.id || '_') AS exchange_cancel_unfinished,
  (SELECT COUNT(*) FROM branch_stock s WHERE s.quantity > 0
     AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.product_id = s.product_id)) AS stocked_without_any_movement,
  (SELECT COUNT(*) FROM products p WHERE p.is_active = 1
     AND NOT EXISTS (SELECT 1 FROM branch_stock s WHERE s.product_id = p.id)) AS products_without_branch_row,
  (SELECT COUNT(*) FROM products p WHERE p.is_active = 1 AND p.stock_quantity < 0
     AND NOT EXISTS (SELECT 1 FROM branch_stock s WHERE s.product_id = p.id)) AS products_without_branch_row_negative,
  (SELECT COUNT(*) FROM held d LEFT JOIN branch_stock x ON x.product_id = d.product_id AND x.branch_id = d.branch_id
     WHERE d.quantity > COALESCE(x.quantity, 0) + 0.000001) AS dates_over_branch,
  (SELECT COUNT(*) FROM products p LEFT JOIN branches_sum b ON b.product_id = p.id
     WHERE ABS(COALESCE(p.stock_quantity, 0) - COALESCE(b.quantity, 0)) > 0.000001) AS total_not_branches,
  (SELECT COUNT(*) FROM inventory_movements) AS control_movements,
  (SELECT COUNT(*) FROM inventory_movements WHERE movement_type = 'remove' AND reason LIKE 'Set products out of stock%') AS control_clear_removals,
  (SELECT COUNT(*) FROM inventory_movements WHERE lower(reason) LIKE '%undo%' OR lower(reason) LIKE '%restore%') AS control_undo_like_reasons,
  (SELECT COUNT(*) FROM inventory_movements WHERE movement_type = 'transfer_in') AS control_transfers_in,
  (SELECT COUNT(*) FROM product_batches) AS control_dates,
  (SELECT COUNT(*) FROM product_batches WHERE lower(notes) LIKE '%import%') AS control_dates_import_notes,
  (SELECT COUNT(*) FROM import_jobs) AS control_import_jobs,
  (SELECT COUNT(*) FROM returns WHERE replacement_sale_id IS NOT NULL) AS control_exchanges
