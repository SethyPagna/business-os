-- counts-m-8-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM product_batches pb WHERE pb.supplier_id IS NULL AND trim(COALESCE(pb.supplier_name,''))<>'') AS dates_with_a_supplier_name_and_no_supplier_link,
 (SELECT COUNT(*) FROM product_batches pb WHERE pb.supplier_id IS NULL AND trim(COALESCE(pb.supplier_name,''))<>'' AND pb.payment_status='credit') AS of_these_unpaid,
 (SELECT COUNT(*) FROM suppliers s WHERE NOT EXISTS(SELECT 1 FROM product_batches pb WHERE pb.supplier_id=s.id)
   AND EXISTS(SELECT 1 FROM product_batches pb WHERE pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND lower(trim(pb.supplier_name))=lower(trim(s.name)))) AS suppliers_that_can_be_deleted_though_dates_carry_their_name,
 (SELECT COUNT(DISTINCT lower(trim(pb.supplier_name))) FROM product_batches pb WHERE pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND trim(pb.supplier_name)<>'' AND pb.payment_status='credit'
   AND NOT EXISTS(SELECT 1 FROM suppliers s WHERE lower(trim(s.name))=lower(trim(pb.supplier_name)))
   AND EXISTS(SELECT 1 FROM audit_logs a WHERE a.entity='supplier' AND a.action='delete' AND json_valid(a.details) AND lower(trim(json_extract(a.details,'$.name')))=lower(trim(pb.supplier_name)))) AS unpaid_names_whose_supplier_was_deleted
;
