-- f29-lane-census: the production counts that decide the open cases of the Free-fit reads lane (F29). Read-only, one row of counts (no name, id, phone or amount is returned).
--   nonzero_branch_batch_rows     rows of branch_batch_stock holding a quantity other than 0 (the zero-quantity list reads them once)
--   zero_quantity_candidates      active, non-group products whose cached stock is 0 and that hold no non-zero branch row, no non-zero lot and no open damaged lot:
--                                 the predicate of GET /api/products/zero-quantity-candidates (routes/products.ts ZERO_QUANTITY_NO_STOCK_HAVING_SQL) as a count; the plain
--                                 branch_batch_stock scan stands in for the partial index of migration 0330, which production does not hold yet
--   active_products               products with is_active = 1
--   movements_by_type             inventory_movements counted per movement type in the buckets the Stock Changes In / Out views use (lib/stockLedgerQuery.ts: out when the
--                                 type is in LEDGER_OUT_TYPES, in when it is any other typed value, untyped when movement_type is NULL and so in neither view)
--   top1..top5_first_letter_products   the five largest groups of active products by the first letter of the name (counts only, no letter)
-- Cost: one pass over products (three times), branch_batch_stock (twice), product_batches, inventory_movements, and an index probe per zero-stock product on branch_stock.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 500000
SELECT
  (SELECT COUNT(*) FROM branch_batch_stock WHERE quantity <> 0) AS nonzero_branch_batch_rows,
  (SELECT COUNT(*) FROM products p
    WHERE p.is_active = 1 AND COALESCE(p.is_group, 0) = 0 AND COALESCE(p.stock_quantity, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM branch_stock bs WHERE bs.product_id = p.id AND bs.quantity <> 0)
      AND p.id NOT IN (SELECT pb.variant_product_id FROM product_batches pb WHERE pb.variant_product_id IS NOT NULL
        AND pb.id IN (SELECT bbs.batch_id FROM branch_batch_stock bbs WHERE bbs.quantity <> 0))
      AND NOT EXISTS (SELECT 1 FROM damaged_stock_lots dl WHERE dl.product_id = p.id AND dl.quantity_remaining <> 0)) AS zero_quantity_candidates,
  (SELECT COUNT(*) FROM products WHERE is_active = 1) AS active_products,
  (SELECT group_concat(bucket || ':' || type_name || '=' || n, ' | ') FROM (
    SELECT
      CASE WHEN movement_type IS NULL THEN 'untyped'
        WHEN movement_type IN ('remove', 'sale', 'supplier_return', 'return_reversal', 'transfer_out', 'row_move_out', 'move_out', 'write_off', 'damage_out', 'replacement_out', 'out') THEN 'out'
        ELSE 'in' END AS bucket,
      COALESCE(movement_type, '(null)') AS type_name,
      COUNT(*) AS n
    FROM inventory_movements GROUP BY 1, 2 ORDER BY 1, 2)) AS movements_by_type,
  (SELECT n FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY upper(substr(trim(name), 1, 1)) ORDER BY n DESC LIMIT 1 OFFSET 0)) AS top1_first_letter_products,
  (SELECT n FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY upper(substr(trim(name), 1, 1)) ORDER BY n DESC LIMIT 1 OFFSET 1)) AS top2_first_letter_products,
  (SELECT n FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY upper(substr(trim(name), 1, 1)) ORDER BY n DESC LIMIT 1 OFFSET 2)) AS top3_first_letter_products,
  (SELECT n FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY upper(substr(trim(name), 1, 1)) ORDER BY n DESC LIMIT 1 OFFSET 3)) AS top4_first_letter_products,
  (SELECT n FROM (SELECT COUNT(*) AS n FROM products WHERE is_active = 1 GROUP BY upper(substr(trim(name), 1, 1)) ORDER BY n DESC LIMIT 1 OFFSET 4)) AS top5_first_letter_products;
