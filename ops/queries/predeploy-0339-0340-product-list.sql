-- predeploy-0339-0340-product-list: before 0339, after 0339 and after 0340 the same query; what the two migrations must bring, and what must not move (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
-- must be, before 0339 | after 0339 | after 0340: indexes_0339 0|4|4, indexes_0340 0|0|2, triggers_0340 0|0|3, stamp_rows 0|0|1, stamp_length 0|0|16, other_flags the same three times.
-- products, active_products, product_units, received_dates, movements and movement_units stay what they were, except for sales and stock work done in between.
SELECT
 (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_products_list_order','idx_products_discount_enabled','idx_product_batches_expiry_day','idx_products_long_expiry_alert')) AS indexes_0339,
 (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_product_batches_expiry_unreadable','idx_products_expiry_unreadable')) AS indexes_0340,
 (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('product_list_stamp_insert','product_list_stamp_delete','product_list_stamp_update')) AS triggers_0340,
 (SELECT COUNT(*) FROM system_flags WHERE key='product_list_stamp') AS stamp_rows,
 (SELECT COALESCE(MAX(length(value)),0) FROM system_flags WHERE key='product_list_stamp') AS stamp_length,
 (SELECT COUNT(*) FROM system_flags WHERE key<>'product_list_stamp') AS other_flags,
 (SELECT COUNT(*) FROM products) AS products,
 (SELECT COUNT(*) FROM products WHERE is_active=1) AS active_products,
 (SELECT ROUND(COALESCE(SUM(stock_quantity),0),4) FROM products) AS product_units,
 (SELECT COUNT(*) FROM product_batches) AS received_dates,
 (SELECT COUNT(*) FROM inventory_movements) AS movements,
 (SELECT ROUND(COALESCE(SUM(quantity),0),4) FROM inventory_movements) AS movement_units;
