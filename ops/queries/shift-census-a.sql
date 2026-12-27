-- shift-census-a: closed shifts without stored figures, counts (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 90000
WITH cancelled AS MATERIALIZED (
  SELECT s.id, s.branch_id, s.cashier_id, s.created_at, s.payments_version,
    (SELECT TOTAL(COALESCE(r.total_refund_usd, 0) - COALESCE(r.owed_reduction_usd, 0)) FROM returns r
      WHERE r.sale_id = s.id AND COALESCE(r.status, 'completed') <> 'cancelled' AND COALESCE(r.return_scope, 'customer') = 'customer') > 0 AS refunded,
    CASE WHEN s.payments_version = 1
      THEN EXISTS (SELECT 1 FROM sale_payment_events e WHERE e.sale_id = s.id AND e.change_is_actual = 1
        AND (e.change_khr > 0 OR (e.change_usd > 0 AND e.amount_paid_khr > 0)))
      ELSE COALESCE(s.change_is_actual, 0) = 1 AND (COALESCE(s.change_khr, 0) > 0 OR (COALESCE(s.change_usd, 0) > 0 AND COALESCE(s.amount_paid_khr, 0) > 0)) END AS changed
  FROM sales s WHERE s.sale_status = 'cancelled'
), money AS MATERIALIZED (
  SELECT id, branch_id, cashier_id, datetime(created_at) AS taken_at, refunded, changed
  FROM cancelled WHERE payments_version = 0 AND (refunded OR changed)
  UNION ALL
  SELECT c.id, e.branch_id, e.cashier_id, e.received_at, c.refunded, c.changed
  FROM cancelled c CROSS JOIN sale_payment_events e ON e.sale_id = c.id
  WHERE c.payments_version = 1 AND (c.refunded OR c.changed) AND (e.drawer_effect = 1 OR e.origin = 'opening')
), closes AS MATERIALIZED (
  SELECT h.id, h.scope_mode, h.user_id, h.branch_id, datetime(h.opened_at) AS opened, datetime(h.closed_at) AS closed
  FROM shift_sessions h
  WHERE h.closed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM shift_close_figures f WHERE f.shift_session_id = h.id)
), hit AS MATERIALIZED (
  SELECT h.id, MAX(m.refunded) AS refunded
  FROM closes h JOIN money m ON m.taken_at >= h.opened AND m.taken_at < h.closed
    AND (h.branch_id IS NULL OR m.branch_id = h.branch_id)
    AND (h.scope_mode = 'shop_wide' OR m.cashier_id = h.user_id)
  GROUP BY h.id
)
SELECT
  (SELECT COUNT(*) FROM closes) AS closes_without_figures,
  (SELECT COUNT(*) FROM hit WHERE refunded) AS with_refunded_sale,
  (SELECT COUNT(*) FROM hit WHERE NOT refunded) AS with_changed_sale,
  (SELECT json_group_array(id) FROM (SELECT id FROM hit ORDER BY id DESC LIMIT 40)) AS shift_ids
