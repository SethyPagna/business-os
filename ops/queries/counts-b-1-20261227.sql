-- counts-b-1-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM returns WHERE sale_id IS NULL AND COALESCE(return_scope,'customer')='customer') AS customer_returns_without_a_sale,
 (SELECT COUNT(*) FROM returns WHERE sale_id IS NULL AND COALESCE(return_scope,'customer')='customer' AND date(created_at,'+7 hours')>'2026-10-05') AS of_these_after_the_owners_rule,
 (SELECT COUNT(*) FROM returns WHERE sale_id IS NULL AND COALESCE(return_scope,'customer')='customer' AND COALESCE(status,'completed')<>'cancelled' AND date(created_at,'+7 hours')>'2026-10-05' AND COALESCE(total_refund_usd,0)>0) AS of_these_standing_with_a_refund
;
