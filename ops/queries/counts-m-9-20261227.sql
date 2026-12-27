-- counts-m-9-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM transfer_operation_receipts WHERE replay_state<>'applied') AS undone_transfers,
 (SELECT COUNT(*) FROM products p WHERE p.is_active=1 AND EXISTS(SELECT 1 FROM transfer_operation_members m JOIN transfer_operation_receipts r ON r.id=m.receipt_id
     WHERE r.replay_state<>'applied' AND (m.source_product_id=p.id OR m.destination_product_id=p.id))) AS products_closed_to_every_merge,
 (SELECT COUNT(*) FROM products p WHERE p.is_active=1 AND EXISTS(SELECT 1 FROM transfer_operation_members m JOIN transfer_operation_receipts r ON r.id=m.receipt_id
     WHERE r.replay_state<>'applied' AND (m.source_product_id=p.id OR m.destination_product_id=p.id))
   AND EXISTS(SELECT 1 FROM products t WHERE t.id<>p.id AND t.is_active=1 AND COALESCE(t.is_group,0)=0 AND t.name_key=p.name_key AND trim(COALESCE(t.barcode,''))=trim(COALESCE(p.barcode,'')))) AS of_these_with_an_equal_product_today
;
