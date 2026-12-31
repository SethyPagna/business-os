-- sales-money-over-total: standing sales that hold more money than their total and are either changed after they were rung or over by a lot.
-- Change is not taken off: a till payment with a large note is normal, so only an over-payment above 100 dollars or a changed sale is listed.
-- ops:min-rows 0
-- ops:max-rows 200
-- ops:max-rows-read 80000
WITH x AS MATERIALIZED (
  SELECT id, COALESCE(amount_paid_usd, 0) + COALESCE(amount_paid_khr, 0) / exchange_rate AS money
  FROM sales
  WHERE sale_status NOT IN ('awaiting_payment', 'cancelled') AND exchange_rate > 0 AND COALESCE(legacy_receipt_number, '') = ''
    AND COALESCE(amount_paid_usd, 0) + COALESCE(amount_paid_khr, 0) / exchange_rate > total_usd + 0.011
)
SELECT s.id AS sale_id, s.receipt_number, datetime(s.created_at, '+7 hours') AS sold_at, s.customer_name, s.customer_phone, s.payment_method, s.payment_details,
  s.total_usd, s.amount_paid_usd, s.amount_paid_khr, s.change_usd, s.change_is_actual, s.return_state, ROUND(x.money - s.total_usd, 2) AS over_usd,
  (SELECT COUNT(*) FROM sale_amendments a WHERE a.sale_id = s.id) AS changes,
  (SELECT TOTAL(r.total_refund_usd) FROM returns r WHERE r.sale_id = s.id AND COALESCE(r.status, 'completed') <> 'cancelled') AS returned_usd
FROM x CROSS JOIN sales s ON s.id = x.id
WHERE x.money - s.total_usd > 100 OR EXISTS (SELECT 1 FROM sale_amendments a WHERE a.sale_id = s.id)
ORDER BY s.id
LIMIT 201
