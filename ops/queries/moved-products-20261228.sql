-- moved-products-20261228: products with a transfer record (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 100000
WITH moved AS MATERIALIZED (
  SELECT source_product_id AS id FROM transfer_operation_members WHERE source_product_id IS NOT NULL
  UNION SELECT destination_product_id FROM transfer_operation_members WHERE destination_product_id IS NOT NULL
)
SELECT COUNT(*) AS moved_products, SUM(p.is_active = 1) AS active, SUM(p.is_active = 1 AND COALESCE(p.stock_quantity, 0) = 0) AS active_without_stock,
 SUM(p.is_active = 0) AS inactive, (SELECT COUNT(*) FROM products WHERE is_active = 1) AS all_active, (SELECT COUNT(*) FROM transfer_operation_members) AS member_rows
FROM moved m JOIN products p ON p.id = m.id
