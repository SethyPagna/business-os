-- counts-m-10-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM inventory_movements WHERE movement_type='adjustment' AND quantity<0) AS removals_shown_as_stock_in,
 (SELECT COUNT(DISTINCT product_id) FROM inventory_movements WHERE movement_type='adjustment' AND quantity<0) AS products_with_such_a_row,
 (SELECT COALESCE(SUM(-quantity),0) FROM inventory_movements WHERE movement_type='adjustment' AND quantity<0) AS units_shown_the_wrong_way,
 (SELECT COUNT(*) FROM inventory_movements WHERE movement_type='adjustment' AND quantity>0 AND reason LIKE 'Merged duplicate product %') AS merges_that_moved_stock
;
