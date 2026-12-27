-- counts-b-3-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(DISTINCT d.return_id) FROM damaged_stock_lots d JOIN returns r ON r.id=d.return_id WHERE COALESCE(r.return_scope,'customer')='customer' AND COALESCE(r.status,'completed')<>'cancelled') AS standing_returns_with_damaged_goods,
 (SELECT COUNT(DISTINCT d.return_id) FROM damaged_stock_lots d JOIN returns r ON r.id=d.return_id WHERE COALESCE(r.return_scope,'customer')='customer' AND COALESCE(r.status,'completed')<>'cancelled' AND d.quantity_remaining=0
   AND EXISTS(SELECT 1 FROM inventory_movements m WHERE m.reference_id=d.return_id AND m.movement_type='write_off' AND m.product_id=d.product_id)) AS of_these_removed_entirely_and_not_cancellable
;
