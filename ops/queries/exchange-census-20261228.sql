-- exchange-census-20261228: standing exchanges by payment form (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 60000
WITH newest AS MATERIALIZED (
  SELECT MAX(datetime(closed_at)) AS closed FROM shift_sessions WHERE closed_at IS NOT NULL
), exchanges AS MATERIALIZED (
  SELECT r.id, datetime(r.created_at) AS made,
    COALESCE(r.total_refund_usd, 0) - COALESCE(r.owed_reduction_usd, 0) > 0 AS paid_back,
    COALESCE(s.source_return_id, 0) = r.id AS own,
    COALESCE(s.money_precision_version, 0) = 1 AS exact,
    CASE WHEN json_valid(s.payment_details) THEN json_type(s.payment_details) = 'array' ELSE 0 END AS readable,
    CASE WHEN json_valid(s.payment_details) AND json_type(s.payment_details) = 'array'
      THEN EXISTS (SELECT 1 FROM json_each(s.payment_details) part
        WHERE CASE WHEN part.type = 'object' THEN json_extract(part.value, '$.refund_credit') = 1 ELSE 0 END)
      ELSE 0 END AS marked
  FROM returns r CROSS JOIN sales s ON s.id = r.replacement_sale_id
  WHERE r.replacement_sale_id IS NOT NULL
    AND COALESCE(r.return_scope, 'customer') = 'customer'
    AND COALESCE(r.status, 'completed') <> 'cancelled'
    AND COALESCE(NULLIF(s.sale_status, ''), 'completed') <> 'cancelled'
)
SELECT
  COUNT(*) AS exchanges,
  COUNT(*) FILTER (WHERE marked) AS with_mark,
  COUNT(*) FILTER (WHERE NOT marked AND NOT paid_back) AS nothing_paid_back,
  COUNT(*) FILTER (WHERE NOT marked AND paid_back) AS without_mark,
  COUNT(*) FILTER (WHERE NOT marked AND paid_back AND own) AS without_mark_own,
  COUNT(*) FILTER (WHERE NOT marked AND paid_back AND exact) AS without_mark_exact,
  COUNT(*) FILTER (WHERE NOT marked AND paid_back AND made < (SELECT closed FROM newest)) AS without_mark_closed,
  COUNT(*) FILTER (WHERE NOT readable) AS unreadable
FROM exchanges
