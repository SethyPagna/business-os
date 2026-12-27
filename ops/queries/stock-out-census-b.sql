-- stock-out-census-b: stock movements of another kind per month (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 900000
SELECT SUBSTR(datetime(m.created_at, '+7 hours'), 1, 7) AS month, COUNT(*) AS movements, ROUND(SUM(m.quantity), 2) AS units,
  ROUND(SUM(COALESCE(ABS(m.total_cost_usd), 0)), 2) AS value_usd
FROM inventory_movements m
JOIN damaged_stock_lots held ON held.id = CAST(SUBSTR(m.reference_id, 13) AS INTEGER)
WHERE m.movement_type = 'in' AND m.reference_id LIKE 'damaged_lot:%' AND held.return_id IS NOT NULL
GROUP BY 1 ORDER BY 1
