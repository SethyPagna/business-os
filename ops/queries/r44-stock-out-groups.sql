-- r44-stock-out-groups: stock taken out by text group (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 3000000
SELECT
  CASE
    WHEN (LOWER(COALESCE(m.reason,'')) LIKE '%broke%' OR LOWER(COALESCE(m.reason,'')) LIKE '%break%' OR LOWER(COALESCE(m.reason,'')) LIKE '%damag%' OR LOWER(COALESCE(m.reason,'')) LIKE '%expir%' OR LOWER(COALESCE(m.reason,'')) LIKE '%leak%' OR LOWER(COALESCE(m.reason,'')) LIKE '%spoil%' OR LOWER(COALESCE(m.reason,'')) LIKE '%crack%' OR LOWER(COALESCE(m.reason,'')) LIKE '%defect%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ខូច%' OR LOWER(COALESCE(m.reason,'')) LIKE '%បែក%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ផុតកំណត់%') THEN '1 broken'
    WHEN (LOWER(COALESCE(m.reason,'')) LIKE '%lost%' OR LOWER(COALESCE(m.reason,'')) LIKE '%loss%' OR LOWER(COALESCE(m.reason,'')) LIKE '%missing%' OR LOWER(COALESCE(m.reason,'')) LIKE '%stolen%' OR LOWER(COALESCE(m.reason,'')) LIKE '%theft%' OR LOWER(COALESCE(m.reason,'')) LIKE '%steal%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ខាត%' OR LOWER(COALESCE(m.reason,'')) LIKE '%បាត់%') THEN '2 lost'
    WHEN (LOWER(COALESCE(m.reason,'')) LIKE '%tester%' OR LOWER(COALESCE(m.reason,'')) LIKE '%sample%' OR LOWER(COALESCE(m.reason,'')) LIKE '%gift%' OR LOWER(COALESCE(m.reason,'')) LIKE '%free%' OR LOWER(COALESCE(m.reason,'')) LIKE '%use%' OR LOWER(COALESCE(m.reason,'')) LIKE '%give%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ប្រើ%' OR LOWER(COALESCE(m.reason,'')) LIKE '%សាក%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ឲ្យ%' OR LOWER(COALESCE(m.reason,'')) LIKE '%អោយ%') THEN '3 used or given'
    WHEN (LOWER(COALESCE(m.reason,'')) LIKE '%mistake%' OR LOWER(COALESCE(m.reason,'')) LIKE '%wrong%' OR LOWER(COALESCE(m.reason,'')) LIKE '%error%' OR LOWER(COALESCE(m.reason,'')) LIKE '%typo%' OR LOWER(COALESCE(m.reason,'')) LIKE '%correct%' OR LOWER(COALESCE(m.reason,'')) LIKE '%count%' OR LOWER(COALESCE(m.reason,'')) LIKE '%check%' OR LOWER(COALESCE(m.reason,'')) LIKE '%recount%' OR LOWER(COALESCE(m.reason,'')) LIKE '%adjust%' OR LOWER(COALESCE(m.reason,'')) LIKE '%update%' OR LOWER(COALESCE(m.reason,'')) LIKE '%old system%' OR LOWER(COALESCE(m.reason,'')) LIKE '%import%' OR LOWER(COALESCE(m.reason,'')) LIKE '%រាប់%' OR LOWER(COALESCE(m.reason,'')) LIKE '%កែ%' OR LOWER(COALESCE(m.reason,'')) LIKE '%ខុស%') THEN '4 count or correction'
    WHEN TRIM(COALESCE(m.reason,'')) = '' THEN '6 no text'
    ELSE '5 other text' END AS text_group,
  CASE WHEN COALESCE(m.reason,'') LIKE '%(Set to %)%' OR COALESCE(m.reason,'') LIKE '%(Set received %' OR COALESCE(m.reason,'') LIKE '%(Set branch total from %' OR COALESCE(m.reason,'') LIKE '%nventory check%' THEN 'Set or count' ELSE 'Remove' END AS made_by,
  COUNT(DISTINCT m.reason) AS different_texts,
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
