-- counts-m-5-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM sales s WHERE s.customer_id IS NULL AND trim(COALESCE(s.customer_name,''))<>'') AS sales_with_a_name_and_no_customer,
 (SELECT COUNT(*) FROM sales s WHERE s.customer_id IS NULL AND trim(COALESCE(s.customer_name,''))<>''
   AND ltrim(replace(replace(replace(replace(trim(COALESCE(s.customer_phone,'')),' ',''),'-',''),'(',''),')',''),'0')<>''
   AND EXISTS(SELECT 1 FROM customers c WHERE ltrim(replace(replace(replace(replace(trim(COALESCE(c.phone,'')),' ',''),'-',''),'(',''),')',''),'0')
     = ltrim(replace(replace(replace(replace(trim(COALESCE(s.customer_phone,'')),' ',''),'-',''),'(',''),')',''),'0'))) AS of_these_with_the_phone_of_a_customer,
 (SELECT COUNT(*) FROM sales s WHERE s.customer_id IS NULL AND trim(COALESCE(s.customer_name,''))<>'' AND s.sale_status='awaiting_payment'
   AND ltrim(replace(replace(replace(replace(trim(COALESCE(s.customer_phone,'')),' ',''),'-',''),'(',''),')',''),'0')<>''
   AND EXISTS(SELECT 1 FROM customers c WHERE ltrim(replace(replace(replace(replace(trim(COALESCE(c.phone,'')),' ',''),'-',''),'(',''),')',''),'0')
     = ltrim(replace(replace(replace(replace(trim(COALESCE(s.customer_phone,'')),' ',''),'-',''),'(',''),')',''),'0'))) AS of_these_not_paid,
 (SELECT COUNT(*) FROM sales s WHERE s.customer_id IS NULL AND trim(COALESCE(s.customer_name,''))<>''
   AND EXISTS(SELECT 1 FROM audit_logs a WHERE a.entity='customer' AND a.action='delete' AND json_valid(a.details)
     AND lower(trim(json_extract(a.details,'$.name')))=lower(trim(s.customer_name)) AND julianday(a.created_at)<julianday(s.created_at))) AS with_the_name_of_a_customer_deleted_before_the_sale
;
