-- broken-back-20261228: returned units by month (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 100000
WITH held AS (
  SELECT h.id, h.product_id, h.branch_id, h.quantity, h.quantity_remaining, COALESCE(h.unit_cost_usd, 0) AS cost, SUBSTR(datetime(sl.created_at, '+7 hours'), 1, 7) AS first_month
  FROM damaged_stock_lots h
  CROSS JOIN returns rt ON rt.id = h.return_id
  CROSS JOIN sales sl ON sl.id = rt.sale_id
  WHERE h.return_id IS NOT NULL AND h.quantity_remaining < h.quantity
    AND COALESCE(rt.status, 'completed') <> 'cancelled' AND COALESCE(rt.return_scope, 'customer') = 'customer'
    AND COALESCE(NULLIF(sl.sale_status, ''), 'completed') <> 'cancelled'
    AND COALESCE(sl.subtotal_usd, 0) > 0 AND COALESCE(sl.subtotal_usd, 0) - COALESCE(sl.discount_usd, 0) - COALESCE(sl.membership_discount_usd, 0) >= 0
    AND EXISTS (SELECT 1 FROM return_items ri CROSS JOIN sale_items si ON si.id = ri.sale_item_id
      WHERE ri.return_id = rt.id AND ri.product_id = h.product_id AND LOWER(TRIM(COALESCE(ri.stock_action, ''))) = 'damaged' AND si.cost_price_usd IS NOT NULL)
  ORDER BY h.id DESC LIMIT 400
), back AS (
  SELECT m.id, m.product_id, m.batch_id, m.quantity AS units, held.cost, held.first_month, SUBSTR(datetime(m.created_at, '+7 hours'), 1, 7) AS month, CASE WHEN m.quantity > held.quantity THEN 1 ELSE 0 END AS mixed,
    SUM(m.quantity) OVER (PARTITION BY m.batch_id ORDER BY m.id DESC) - m.quantity AS put_back_later
  FROM held
  CROSS JOIN inventory_movements m ON m.reference_id = 'damaged_lot:' || held.id AND m.movement_type = 'in'
  WHERE m.quantity > 0
  ORDER BY m.id DESC LIMIT 400
), leaving AS (
  SELECT b.units, b.cost, ABS(o.quantity) AS q, o.movement_type AS how, SUBSTR(datetime(o.created_at, '+7 hours'), 1, 7) AS month,
    SUM(ABS(o.quantity)) OVER (PARTITION BY b.id ORDER BY o.id) AS upto
  FROM back b
  CROSS JOIN inventory_movements o ON o.product_id = b.product_id AND o.id > b.id AND o.batch_id = b.batch_id AND o.movement_type IN ('sale', 'remove', 'write_off', 'delete')
), as_broken AS (
  SELECT SUBSTR(datetime(s2.created_at, '+7 hours'), 1, 7) AS month, held.first_month, again.quantity AS units, again.quantity * COALESCE(again.cost_price_usd, 0) AS again_cost, again.quantity * held.cost AS first_cost
  FROM held
  CROSS JOIN sale_items again ON again.product_id = held.product_id AND again.damaged_lot_id = held.id
  CROSS JOIN sales s2 ON s2.id = again.sale_id
  WHERE COALESCE(NULLIF(s2.sale_status, ''), 'completed') <> 'cancelled'
), facts(month, put_back, put_back_cost, mixed, left_for_sure, sold, sold_cost, removed, removed_cost, broken, broken_cost, first_cost) AS (
  SELECT month, units, units * cost, mixed,
    CASE WHEN batch_id IS NULL THEN 0 ELSE MAX(0, units - MAX(0, COALESCE((SELECT SUM(s.quantity) FROM branch_batch_stock s WHERE s.batch_id = back.batch_id), 0) - put_back_later)) END, 0, 0, 0, 0, 0, 0, 0
  FROM back
  UNION ALL
  SELECT month, 0, 0, 0, 0, CASE WHEN how = 'sale' THEN gone ELSE 0 END, CASE WHEN how = 'sale' THEN gone * cost ELSE 0 END,
    CASE WHEN how = 'sale' THEN 0 ELSE gone END, CASE WHEN how = 'sale' THEN 0 ELSE gone * cost END, 0, 0, 0
  FROM (SELECT month, how, cost, MAX(0, MIN(q, units - (upto - q))) AS gone FROM leaving)
  UNION ALL
  SELECT month, 0, 0, 0, 0, 0, 0, 0, 0, units, again_cost, 0 FROM as_broken
  UNION ALL
  SELECT first_month, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, units * cost FROM back
  UNION ALL
  SELECT first_month, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, first_cost FROM as_broken
)
SELECT month, ROUND(SUM(put_back), 2) AS put_back_units, ROUND(SUM(put_back_cost), 2) AS put_back_cost, SUM(mixed) AS mixed, ROUND(SUM(left_for_sure), 2) AS left_for_sure,
  ROUND(SUM(sold), 2) AS sold_again_units, ROUND(SUM(sold_cost), 2) AS sold_again_cost, ROUND(SUM(removed), 2) AS removed_again_units, ROUND(SUM(removed_cost), 2) AS removed_again_cost,
  ROUND(SUM(broken), 2) AS sold_as_broken_units, ROUND(SUM(broken_cost), 2) AS sold_as_broken_cost, ROUND(SUM(first_cost), 2) AS first_sale_cost,
  CASE WHEN (SELECT COUNT(*) FROM held) = 400 OR (SELECT COUNT(*) FROM back) = 400 THEN 1 ELSE 0 END AS cut
FROM facts GROUP BY month ORDER BY month DESC LIMIT 12;
