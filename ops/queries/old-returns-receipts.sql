-- old-returns-receipts: the customer returns written before 0260 (refund_currency IS NULL) with money on a sale that is not Not Paid now, each with its receipt and return number. No names. Read-only.
-- ops:min-rows 0
-- ops:max-rows 20
-- ops:max-rows-read 400000
SELECT s.receipt_number, r.return_number, date(r.created_at, '+7 hours') AS day, ROUND(COALESCE(r.total_refund_usd, 0), 2) AS usd, s.sale_status, ROUND(COALESCE(s.total_usd, 0), 2) AS total, ROUND(COALESCE(s.amount_paid_usd, 0), 2) AS paid
FROM returns r LEFT JOIN sales s ON s.id = r.sale_id
WHERE r.refund_currency IS NULL AND COALESCE(r.return_scope, 'customer') = 'customer' AND COALESCE(r.status, 'completed') <> 'cancelled'
  AND COALESCE(r.total_refund_usd, 0) > 0 AND COALESCE(s.sale_status, '') <> 'awaiting_payment'
ORDER BY r.created_at
