-- old-returns-debt-census: customer returns written before 0260 (refund_currency IS NULL), by what their sale says now. Counts and sums only. Read-only.
-- On a sale that is Not Paid now the app reads such a return as lowering the debt; on any other sale as dollar cash out of the drawer. Open question
-- (owner, 6 Oct 2026): which of the second kind were returned while the sale was Not Paid. paid_later = the audit log shows the sale leaving Not Paid after the return.
-- ops:min-rows 0
-- ops:max-rows 20
-- ops:max-rows-read 400000
WITH r AS MATERIALIZED (
  SELECT r.id, r.sale_id, COALESCE(r.total_refund_usd, 0) AS usd, COALESCE(datetime(r.created_at), r.created_at) AS at, s.sale_status, (COALESCE(s.legacy_receipt_number, '') <> '') AS old_system,
    COALESCE(s.total_usd, 0) AS total, COALESCE(s.amount_paid_usd, 0) AS paid
  FROM returns r LEFT JOIN sales s ON s.id = r.sale_id
  WHERE r.refund_currency IS NULL AND COALESCE(r.return_scope, 'customer') = 'customer' AND COALESCE(r.status, 'completed') <> 'cancelled'
)
SELECT COALESCE(sale_status, 'no sale') AS sale_status, old_system, COUNT(*) AS returns_n, ROUND(SUM(usd), 2) AS refund_usd, MIN(date(at)) AS first_day, MAX(date(at)) AS last_day,
  ROUND(SUM(CASE WHEN total - usd < paid - 0.005 THEN usd ELSE 0 END), 2) AS refund_where_money_came_in,
  SUM(usd > 0) AS with_money,
  SUM(usd > 0 AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity IN ('sale', 'sales') AND a.entity_id = CAST(r.sale_id AS TEXT) AND a.created_at >= r.at
    AND COALESCE(a.old_value, '') || COALESCE(a.details, '') LIKE '%awaiting_payment%')) AS paid_later
FROM r GROUP BY 1, 2 ORDER BY 3 DESC
