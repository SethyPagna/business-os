-- counts-w-1-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM sales WHERE sale_status<>'cancelled' AND receipt_number NOT LIKE 'IMP-%' AND exchange_rate>0 AND COALESCE(amount_paid_usd,0)+COALESCE(amount_paid_khr,0)/exchange_rate-total_usd>=0.03) AS sales_paid_above_the_total,
 (SELECT COUNT(*) FROM sales WHERE sale_status<>'cancelled' AND receipt_number NOT LIKE 'IMP-%' AND exchange_rate>0 AND COALESCE(amount_paid_usd,0)+COALESCE(amount_paid_khr,0)/exchange_rate-total_usd>=0.03 AND COALESCE(change_is_actual,0)=0) AS of_these_without_recorded_change,
 (SELECT COUNT(*) FROM sales WHERE sale_status<>'cancelled' AND receipt_number NOT LIKE 'IMP-%' AND exchange_rate>0 AND COALESCE(amount_paid_usd,0)+COALESCE(amount_paid_khr,0)/exchange_rate-total_usd>=0.03 AND COALESCE(change_is_actual,0)=0 AND (LOWER(COALESCE(payment_method,'')) LIKE '%cash%' OR LOWER(COALESCE(payment_details,'')) LIKE '%cash%') AND date(created_at,'+7 hours')>='2026-11-01') AS of_these_cash_since_november
;
