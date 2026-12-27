-- counts-e-7-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM returns r JOIN sales s ON s.id=r.sale_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND s.sale_status='cancelled' AND COALESCE(r.total_refund_usd,0)-COALESCE(r.owed_reduction_usd,0)>0) AS refunds_of_sales_cancelled_later,
 (SELECT COUNT(*) FROM returns r JOIN sales s ON s.id=r.sale_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND s.sale_status='cancelled' AND COALESCE(r.total_refund_usd,0)-COALESCE(r.owed_reduction_usd,0)>0
   AND (LOWER(COALESCE(s.payment_method,'')) LIKE '%cash%' OR LOWER(COALESCE(s.payment_details,'')) LIKE '%cash%')) AS of_these_paid_at_least_partly_in_cash,
 (SELECT COUNT(*) FROM returns r JOIN sales s ON s.id=r.sale_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND s.sale_status='cancelled' AND COALESCE(r.total_refund_usd,0)-COALESCE(r.owed_reduction_usd,0)>0
   AND (LOWER(COALESCE(s.payment_method,'')) LIKE '%cash%' OR LOWER(COALESCE(s.payment_details,'')) LIKE '%cash%') AND r.branch_id IS s.branch_id AND date(r.created_at,'+7 hours')=date(s.created_at,'+7 hours')) AS of_these_on_the_day_of_the_sale
;
