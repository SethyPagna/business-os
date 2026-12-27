-- counts-m-2-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM undo_snapshots u WHERE u.kind LIKE 'product.merge%' AND u.status='applied') AS merges_that_stand,
 (SELECT COUNT(*) FROM undo_snapshots u WHERE u.kind LIKE 'product.merge%' AND u.status='applied' AND json_valid(u.payload_json)
   AND json_array_length(COALESCE(json_extract(u.payload_json,'$.repointedBatches'),'[]'))>0) AS of_these_that_moved_a_date_to_the_kept_product,
 (SELECT COUNT(*) FROM undo_snapshots u WHERE u.kind LIKE 'product.merge%' AND u.status='applied' AND json_valid(u.payload_json)
   AND EXISTS(SELECT 1 FROM json_each(u.payload_json,'$.repointedBatches') b, transfer_operation_members m, json_each(m.allocations_json) a
     WHERE json_extract(a.value,'$.source_batch_id')=json_extract(b.value,'$.id') OR json_extract(a.value,'$.destination_batch_id')=json_extract(b.value,'$.id'))) AS of_these_whose_moved_date_was_transferred_so_undo_fails
;
