-- held-goods-20261228: held goods counts (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 150000
SELECT (SELECT COUNT(*) FROM returns) AS returns_all,
 (SELECT COUNT(*) FROM damaged_stock_lots) AS held_all,
 (SELECT COUNT(*) FROM damaged_stock_lots WHERE return_id IS NOT NULL) AS held_from_returns,
 (SELECT COUNT(*) FROM damaged_stock_lots WHERE return_id IS NOT NULL AND quantity_remaining < quantity) AS held_from_returns_moved,
 (SELECT COUNT(*) FROM inventory_movements WHERE reference_id LIKE 'damaged_lot:%') AS moves_of_held,
 (SELECT COUNT(*) FROM return_items WHERE LOWER(TRIM(COALESCE(stock_action, ''))) = 'damaged') AS return_lines_broken
