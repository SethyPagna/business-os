-- raised-sales-covered-by-change: sales that read paid, were raised after they were rung, and whose money covers the total only
-- because the change that the sale shows is not taken off. A list to look at, not a verdict: the change may never have been handed over.
-- ops:min-rows 0
-- ops:max-rows 200
-- ops:max-rows-read 80000
WITH a AS MATERIALIZED (
  SELECT sale_id, MIN(id) AS first_id, MAX(id) AS last_id, COUNT(*) AS n FROM sale_amendments GROUP BY sale_id
),
x AS MATERIALIZED (
  SELECT s.id, s.created_at, s.total_usd, s.exchange_rate AS rate,
    COALESCE(s.amount_paid_usd, 0) AS paid_usd, COALESCE(s.amount_paid_khr, 0) AS paid_khr,
    COALESCE(s.change_usd, 0) AS change_usd, COALESCE(s.change_khr, 0) AS change_khr, s.change_is_actual, s.customer_name, a.n,
    (SELECT total_before_usd FROM sale_amendments WHERE id = a.first_id) AS total_before,
    (SELECT total_after_usd FROM sale_amendments WHERE id = a.last_id) AS total_after
  FROM a CROSS JOIN sales s ON s.id = a.sale_id
  WHERE s.sale_status NOT IN ('awaiting_payment', 'cancelled') AND s.exchange_rate > 0
)
SELECT id AS sale_id, created_at, customer_name, total_before, total_after, total_usd, paid_usd, paid_khr, change_usd, change_khr, change_is_actual, rate, n AS changes,
  ROUND(paid_usd + paid_khr / rate - total_before, 4) AS over_before_usd,
  ROUND(paid_usd + paid_khr / rate - total_usd, 4) AS over_now_usd
FROM x
WHERE total_usd > total_before + 0.005 AND paid_usd + paid_khr / rate > total_before + 0.005 AND paid_usd + paid_khr / rate >= total_usd - 0.005
ORDER BY id
LIMIT 201
