-- cost-parts-20261228: cost parts of removals (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 300000
SELECT COUNT(DISTINCT m.id) AS removals, ROUND(SUM(ABS(a.quantity)), 2) AS units, ROUND(SUM(ABS(a.quantity) * pb.unit_cost_usd), 2) AS hidden_usd
FROM inventory_movements m JOIN dated_stock_count_batch_actions a ON a.movement_id = m.id JOIN product_batches pb ON pb.id = a.batch_id
WHERE m.movement_type = 'remove' AND m.quantity > 0 AND m.unit_cost_usd IS NULL AND m.total_cost_usd IS NULL AND pb.unit_cost_usd IS NOT NULL
  AND COALESCE(m.reason, '') <> 'Dated stock count import'
