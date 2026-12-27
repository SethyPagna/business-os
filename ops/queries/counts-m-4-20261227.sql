-- counts-m-4-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM transfer_operation_receipts WHERE replay_state='applied') AS transfers_that_stand,
 (SELECT COUNT(*) FROM transfer_operation_members m JOIN transfer_operation_receipts r ON r.id=m.receipt_id
   WHERE r.replay_state='applied' AND EXISTS(SELECT 1 FROM json_each(m.allocations_json) a JOIN product_batches pb ON pb.id=json_extract(a.value,'$.source_batch_id') JOIN products p ON p.id=pb.variant_product_id
     WHERE p.is_active=1 AND pb.variant_product_id<>m.source_product_id)) AS of_these_naming_another_product_than_their_date_has
;
