-- raised-sales-money-steps: for raised sales that still hold more money than their total, when they were raised and when money was recorded.
-- ops:min-rows 0
-- ops:max-rows 400
-- ops:max-rows-read 80000
WITH a AS MATERIALIZED (SELECT DISTINCT sale_id FROM sale_amendments),
x AS MATERIALIZED (
  SELECT s.id FROM a CROSS JOIN sales s ON s.id = a.sale_id
  WHERE s.sale_status NOT IN ('awaiting_payment', 'cancelled') AND s.exchange_rate > 0
    AND COALESCE(s.amount_paid_usd, 0) + COALESCE(s.amount_paid_khr, 0) / s.exchange_rate > s.total_usd + 0.005
)
SELECT x.id AS sale_id, 'rung' AS step, s.created_at AS at,
  json_extract(s.creation_snapshot_json, '$.sale_status') AS what, json_extract(s.creation_snapshot_json, '$.total_usd') AS a_usd, json_extract(s.creation_snapshot_json, '$.amount_paid_usd') AS b_usd
FROM x CROSS JOIN sales s ON s.id = x.id
UNION ALL
SELECT x.id, 'raised', m.created_at, m.kind, m.total_before_usd, m.total_after_usd FROM x CROSS JOIN sale_amendments m ON m.sale_id = x.id WHERE m.total_before_usd <> m.total_after_usd
UNION ALL
SELECT x.id, 'record', e.occurred_at, e.kind, NULL, NULL FROM x CROSS JOIN sale_record_events e ON e.sale_id = x.id WHERE e.kind IN ('payment_changed', 'payment_settled')
ORDER BY 1, 3
LIMIT 401
