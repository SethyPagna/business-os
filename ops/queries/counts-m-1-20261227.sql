-- counts-m-1-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(DISTINCT reason) FROM inventory_movements WHERE movement_type='adjustment' AND quantity<0 AND reason LIKE '%) removed
 (SELECT COALESCE(SUM(-quantity),0) FROM inventory_movements WHERE movement_type='adjustment' AND quantity<0 AND reason LIKE '%) removed
 (SELECT COUNT(DISTINCT si.id) FROM products p JOIN product_batches pb ON pb.variant_product_id=p.id JOIN sale_item_batch_allocations a ON a.batch_id=pb.id JOIN sale_items si ON si.id=a.sale_item_id
   WHERE p.is_active IS NOT 1 AND si.product_id<>p.id) AS sale_lines_on_a_date_of_a_removed_product,
 (SELECT COUNT(DISTINCT si.id) FROM products p JOIN product_batches pb ON pb.variant_product_id=p.id JOIN sale_item_batch_allocations a ON a.batch_id=pb.id JOIN sale_items si ON si.id=a.sale_item_id JOIN sales s ON s.id=si.sale_id
   WHERE p.is_active IS NOT 1 AND si.product_id<>p.id AND s.sale_status<>'cancelled') AS of_these_on_sales_not_cancelled,
 (SELECT COUNT(DISTINCT si.id) FROM products p JOIN product_batches pb ON pb.variant_product_id=p.id JOIN sale_item_batch_allocations a ON a.batch_id=pb.id JOIN sale_items si ON si.id=a.sale_item_id JOIN sales s ON s.id=si.sale_id
   WHERE p.is_active IS NOT 1 AND si.product_id<>p.id AND s.sale_status='awaiting_payment') AS of_these_not_paid
;
