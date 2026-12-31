-- owner-list-short-completed-sales: the list the owner checks by hand, for the sales that forensics-completed-short-rows names.
-- One row per sale, with its customer, its lines and what was changed later, as JSON. The answer is encrypted on the runner.
-- ops:min-rows 0
-- ops:max-rows 60
-- ops:max-rows-read 60000
WITH rr AS MATERIALIZED (
  SELECT sale_id, SUM(COALESCE(owed_reduction_usd, 0)) AS lowered
  FROM returns
  WHERE refund_currency IS NOT NULL AND COALESCE(return_scope, 'customer') = 'customer' AND COALESCE(status, 'completed') <> 'cancelled'
  GROUP BY sale_id
),
s AS MATERIALIZED (
  SELECT x.id,
    CASE WHEN x.sale_status = 'awaiting_payment' OR (x.sale_status IN ('partial_return', 'returned') AND x.status_before_return = 'awaiting_payment')
      THEN 'awaiting_payment' WHEN x.sale_status = 'cancelled' THEN 'cancelled' ELSE 'completed' END AS pay,
    COALESCE(x.total_usd, 0) AS total, x.exchange_rate AS rate,
    COALESCE(x.amount_paid_usd, 0) AS paid_usd, COALESCE(x.amount_paid_khr, 0) AS paid_khr,
    CASE WHEN COALESCE(x.legacy_receipt_number, '') <> '' OR (x.client_request_id >= 'sales-import:' AND x.client_request_id < 'sales-import;') THEN 1 ELSE 0 END AS imported,
    COALESCE(r.lowered, 0) AS lowered
  FROM sales x LEFT JOIN rr r ON r.sale_id = x.id
),
k AS MATERIALIZED (
  SELECT id, total, rate, paid_usd, paid_khr, lowered FROM s
  WHERE pay = 'completed' AND imported = 0 AND rate > 0 AND total - lowered - paid_usd - paid_khr / rate > 0.005000001 AND NOT (paid_khr > 0 AND (total - lowered - paid_usd) * rate - paid_khr < 99.9999)
)
SELECT k.id AS sale_id, x.receipt_number, datetime(x.created_at, '+7 hours') AS sold_at, x.cashier_name, x.branch_name,
  x.customer_name, x.customer_phone, x.payment_method, x.notes,
  k.total AS total_usd, k.lowered AS lowered_usd, k.paid_usd, k.paid_khr, k.rate AS exchange_rate,
  ROUND(k.total - k.lowered - k.paid_usd - k.paid_khr / k.rate, 2) AS missing_usd,
  x.discount_usd, x.delivery_fee_usd, x.is_delivery,
  (SELECT json_group_array(json_object('product', i.product_name, 'quantity', i.quantity, 'price', i.applied_price_usd, 'total', i.total_usd))
    FROM (SELECT * FROM sale_items WHERE sale_id = k.id ORDER BY id) i) AS lines_json,
  (SELECT json_group_array(json_object('at', datetime(a.created_at, '+7 hours'), 'kind', a.kind, 'product', a.product_name,
      'from', a.quantity_before, 'to', a.quantity_after, 'by', a.user_name, 'before', a.total_before_usd, 'after', a.total_after_usd))
    FROM (SELECT * FROM sale_amendments WHERE sale_id = k.id ORDER BY id) a) AS changes_json
FROM k CROSS JOIN sales x ON x.id = k.id
ORDER BY k.id
LIMIT 61
