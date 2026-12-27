-- r44-stock-out-by-month: stock taken out per month and kind (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 3000000
SELECT
  substr(datetime(m.created_at, '+7 hours'), 1, 7) AS month,
  CASE
    WHEN CAST(m.reference_id AS TEXT) LIKE 'stock-clear:%' THEN '4 Set No Stock'
    WHEN COALESCE(m.reason, '') LIKE 'Inventory check approved:%' OR COALESCE(m.reason, '') LIKE 'Redo: Inventory check approved:%' THEN '2 Count approval'
    WHEN COALESCE(m.reason, '') LIKE 'Inventory check:%' OR COALESCE(m.reason, '') LIKE 'Inventory check (%'
      OR COALESCE(m.reason, '') LIKE 'ការរាប់ស្តុក:%' OR COALESCE(m.reason, '') LIKE 'ការរាប់ស្តុក (%'
      OR COALESCE(m.reason, '') LIKE 'Redo: Inventory check%' OR COALESCE(m.reason, '') LIKE 'Redo: ការរាប់ស្តុក%' THEN '3 Fix stock / Set after approval'
    WHEN COALESCE(m.reason, '') LIKE '%(Set to %)%' OR COALESCE(m.reason, '') LIKE '%(Set received %'
      OR COALESCE(m.reason, '') LIKE '%(Set branch total from %' THEN '1 Set'
    WHEN COALESCE(m.reason, '') LIKE 'Quantity correction (received date #%' THEN '5 Received-date correction'
    WHEN m.movement_type = 'write_off' THEN '7 Damaged or returned write-off'
    ELSE '6 Remove (typed by a person) and other'
  END AS source,
  COUNT(*) AS records,
  ROUND(SUM(m.quantity), 3) AS units,
  ROUND(SUM(CASE
    WHEN m.total_cost_usd IS NOT NULL AND m.total_cost_usd <> 0 THEN ABS(m.total_cost_usd)
    WHEN m.unit_cost_usd IS NOT NULL AND m.unit_cost_usd <> 0 THEN ABS(m.unit_cost_usd) * m.quantity
    WHEN m.total_cost_usd IS NOT NULL OR m.unit_cost_usd IS NOT NULL THEN 0
    WHEN pb.unit_cost_usd IS NOT NULL THEN ABS(pb.unit_cost_usd) * m.quantity
    ELSE 0
  END), 2) AS value_usd,
  SUM(CASE WHEN m.total_cost_usd IS NULL AND m.unit_cost_usd IS NULL AND pb.unit_cost_usd IS NULL THEN 1 ELSE 0 END) AS records_without_cost
FROM inventory_movements m
LEFT JOIN product_batches pb ON pb.id = m.batch_id
WHERE m.created_at >= '2026-08-31'
  AND datetime(m.created_at, '+7 hours') >= '2026-09-01'
  AND m.movement_type IN ('remove', 'write_off', 'delete')
  AND m.quantity > 0
  AND (m.reference_id IS NULL OR CAST(m.reference_id AS TEXT) NOT LIKE 'revert:%')
  AND COALESCE(m.reason, '') NOT IN ('Dated stock count import')
  AND NOT EXISTS (
    WITH RECURSIVE chain_rows(id, depth) AS (
      SELECT rv.id, 1 FROM inventory_movements rv WHERE rv.reference_id = 'revert:' || CAST(m.id AS TEXT) AND rv.id > m.id
      UNION ALL
      SELECT rv.id, chain.depth + 1 FROM inventory_movements rv JOIN chain_rows chain ON rv.reference_id = 'revert:' || CAST(chain.id AS TEXT) WHERE rv.id > chain.id
    )
    SELECT 1 FROM chain_rows chain WHERE chain.depth % 2 = 1
      AND NOT EXISTS (SELECT 1 FROM inventory_movements next_revert WHERE next_revert.reference_id = 'revert:' || CAST(chain.id AS TEXT) AND next_revert.id > chain.id)
  )
  AND (m.movement_type NOT IN ('write_off', 'delete') OR m.reference_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM inventory_movements rv2 WHERE rv2.reference_id = 'revert:' || CAST(m.reference_id AS TEXT)))
GROUP BY 1, 2
ORDER BY 1, 2
