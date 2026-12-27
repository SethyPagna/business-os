-- stock-out-census-a: stock movements of one kind per month (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 900000
SELECT SUBSTR(datetime(m.created_at, '+7 hours'), 1, 7) AS month,
  CASE WHEN m.reference_id LIKE 'damaged_lot:%' THEN 'later' ELSE 'in the return' END AS place,
  COUNT(*) AS movements,
  ROUND(SUM(m.quantity), 2) AS units,
  ROUND(SUM(CASE WHEN COALESCE(m.total_cost_usd, 0) <> 0 THEN ABS(m.total_cost_usd)
    WHEN COALESCE(m.unit_cost_usd, 0) <> 0 THEN ABS(m.unit_cost_usd) * m.quantity
    WHEN m.total_cost_usd IS NOT NULL OR m.unit_cost_usd IS NOT NULL THEN 0
    ELSE COALESCE(ABS(pb.unit_cost_usd), 0) * m.quantity END), 2) AS value_usd,
  SUM(CASE WHEN m.total_cost_usd IS NULL AND m.unit_cost_usd IS NULL AND pb.unit_cost_usd IS NULL THEN 1 ELSE 0 END) AS without_cost,
  SUM(CASE WHEN held.quantity < m.quantity THEN 1 ELSE 0 END) AS mixed_rows
FROM inventory_movements m
LEFT JOIN product_batches pb ON pb.id = m.batch_id
LEFT JOIN damaged_stock_lots held ON m.reference_id LIKE 'damaged_lot:%' AND held.id = CAST(SUBSTR(m.reference_id, 13) AS INTEGER)
JOIN returns rt ON rt.id = CASE WHEN m.reference_id LIKE 'damaged_lot:%' THEN held.return_id
  WHEN CAST(m.reference_id AS TEXT) NOT GLOB '*[^0-9]*' THEN CAST(m.reference_id AS INTEGER) END
JOIN sales sl ON sl.id = rt.sale_id
WHERE m.movement_type = 'write_off' AND m.quantity > 0
  AND COALESCE(rt.status, 'completed') <> 'cancelled' AND COALESCE(rt.return_scope, 'customer') = 'customer'
  AND COALESCE(NULLIF(sl.sale_status, ''), 'completed') <> 'cancelled'
GROUP BY 1, 2 ORDER BY 1, 2

