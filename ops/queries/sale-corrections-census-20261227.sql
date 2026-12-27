-- sale-corrections-census-20261227: how many sales had damaged stock lines, corrected lines, notes, tax or a refund before a cancel (counts only, no names).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM sale_items WHERE damaged_lot_id IS NOT NULL) AS damaged_lines_now,
 (SELECT COUNT(DISTINCT reference_id) FROM inventory_movements WHERE movement_type='damage_out' AND quantity<0 AND reference_id IS NOT NULL) AS sales_that_took_damaged_units,
 (SELECT COUNT(*) FROM sale_items si WHERE si.damaged_lot_id IS NOT NULL AND EXISTS (SELECT 1 FROM sale_amendments a WHERE a.sale_id=si.sale_id AND a.sale_item_id=si.id AND a.kind IN ('line_quantity_increased','line_quantity_decreased'))) AS damaged_lines_quantity_edited,
 (SELECT COUNT(DISTINCT m.reference_id) FROM inventory_movements m WHERE m.movement_type='damage_out' AND m.quantity<0 AND m.reference_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id=m.reference_id AND si.damaged_lot_id IS NOT NULL)) AS sales_whose_damaged_line_is_gone,
 (SELECT COUNT(DISTINCT si.id) FROM sale_items si JOIN return_items ri ON ri.sale_item_id=si.id JOIN returns r ON r.id=ri.return_id WHERE si.damaged_lot_id IS NOT NULL AND COALESCE(r.status,'completed')<>'cancelled') AS damaged_lines_returned,
 (SELECT COUNT(DISTINCT si.id) FROM sale_items si JOIN return_items ri ON ri.sale_item_id=si.id JOIN returns r ON r.id=ri.return_id WHERE si.damaged_lot_id IS NOT NULL AND COALESCE(r.status,'completed')<>'cancelled' AND ri.stock_action='restock') AS damaged_lines_returned_to_good_stock,
 (SELECT COUNT(*) FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.damaged_lot_id IS NOT NULL AND s.sale_status='cancelled') AS damaged_lines_in_cancelled_sales,
 (SELECT COUNT(*) FROM sales WHERE notes IN ('Undo sale status update','Redo sale status update')) AS notes_with_machine_text,
 (SELECT COUNT(*) FROM sales WHERE notes='') AS notes_written_empty_by_a_status_change,
 (SELECT COUNT(*) FROM sales WHERE TRIM(COALESCE(notes,''))<>'') AS sales_with_a_note_now,
 (SELECT COUNT(*) FROM settings WHERE key='tax_rate' AND CAST(COALESCE(value,'0') AS REAL)<>0) AS tax_rate_not_zero,
 (SELECT COUNT(*) FROM settings WHERE key='tax_enabled' AND LOWER(TRIM(COALESCE(value,''))) IN ('0','false','no','off')) AS tax_switched_off,
 (SELECT COUNT(*) FROM sales WHERE COALESCE(tax_usd,0)<>0) AS sales_with_tax,
 (SELECT COUNT(*) FROM returns r JOIN sales s ON s.id=r.sale_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND s.sale_status='cancelled' AND COALESCE(r.total_refund_usd,0)-COALESCE(r.owed_reduction_usd,0)>0) AS refunds_of_sales_cancelled_later
