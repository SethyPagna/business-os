-- owner-list-over-completed-sales: the list the owner checks by hand, for the sales that sales-money-over-total names.
-- One row per sale, with its customer, its lines and what was changed later, as JSON. The answer is encrypted on the runner.
-- ops:min-rows 0
-- ops:max-rows 60
-- ops:max-rows-read 80000
WITH k AS MATERIALIZED (
  SELECT id, COALESCE(total_usd, 0) AS total, exchange_rate AS rate, COALESCE(amount_paid_usd, 0) AS paid_usd, COALESCE(amount_paid_khr, 0) AS paid_khr, 0 AS lowered
  FROM sales
  WHERE sale_status NOT IN ('awaiting_payment', 'cancelled') AND exchange_rate > 0 AND COALESCE(legacy_receipt_number, '') = ''
    AND COALESCE(amount_paid_usd, 0) + COALESCE(amount_paid_khr, 0) / exchange_rate > total_usd + 0.011
    AND (COALESCE(amount_paid_usd, 0) + COALESCE(amount_paid_khr, 0) / exchange_rate > total_usd + 100 OR EXISTS (SELECT 1 FROM sale_amendments a WHERE a.sale_id = sales.id))
)
SELECT k.id AS sale_id, x.receipt_number, datetime(x.created_at, '+7 hours') AS sold_at, x.cashier_name, x.branch_name,
  x.customer_name, x.customer_phone, x.payment_method, x.notes,
  k.total AS total_usd, k.lowered AS lowered_usd, k.paid_usd, k.paid_khr, k.rate AS exchange_rate,
  ROUND(k.total - k.lowered - k.paid_usd - k.paid_khr / k.rate, 2) AS missing_usd, x.payment_details,
  x.discount_usd, x.delivery_fee_usd, x.is_delivery,
  (SELECT json_group_array(json_object('product', i.product_name, 'quantity', i.quantity, 'price', i.applied_price_usd, 'total', i.total_usd))
    FROM (SELECT * FROM sale_items WHERE sale_id = k.id ORDER BY id) i) AS lines_json,
  (SELECT json_group_array(json_object('at', datetime(a.created_at, '+7 hours'), 'kind', a.kind, 'product', a.product_name,
      'from', a.quantity_before, 'to', a.quantity_after, 'by', a.user_name, 'before', a.total_before_usd, 'after', a.total_after_usd))
    FROM (SELECT * FROM sale_amendments WHERE sale_id = k.id ORDER BY id) a) AS changes_json
FROM k CROSS JOIN sales x ON x.id = k.id
ORDER BY k.id
LIMIT 61
