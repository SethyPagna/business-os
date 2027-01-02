-- How the movement rows that touch held or thrown-away units are stored: type, sign, kind of reference, branch name.
-- Counts only, no names. Decides how before and after of older rows are read.
-- ops:min-rows 0
-- ops:max-rows 400
-- ops:max-rows-read 400000
SELECT movement_type AS type,
  CASE WHEN quantity < 0 THEN 'below' WHEN quantity > 0 THEN 'above' ELSE 'zero' END AS sign,
  CASE WHEN reference_id IS NULL OR reference_id = '' THEN 'none'
    WHEN reference_id LIKE 'damaged_lot:%' THEN 'damaged_lot'
    WHEN reference_id LIKE 'revert:%' THEN 'revert'
    WHEN reference_id LIKE 'product_remove:%' THEN 'product_remove'
    WHEN CAST(reference_id AS TEXT) NOT GLOB '*[^0-9]*' THEN 'number' ELSE 'other' END AS reference,
  CASE WHEN branch_name IS NULL OR branch_name = '' THEN 'empty' ELSE 'named' END AS branch_label,
  COUNT(*) AS n, SUM(quantity) AS units, MIN(substr(created_at, 1, 10)) AS first_day, MAX(substr(created_at, 1, 10)) AS last_day
FROM inventory_movements
WHERE movement_type IN ('damage_in', 'damage_reversal', 'damage_out', 'write_off', 'sale_from_damaged')
GROUP BY 1, 2, 3, 4
ORDER BY 1, 2, 3, 4
