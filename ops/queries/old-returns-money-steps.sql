-- old-returns-money-steps: for the eight old returns with money (see old-returns-receipts), every recorded step of their sale in order: rung, paid, returned, changed. Amounts and states only. Read-only.
-- ops:min-rows 0
-- ops:max-rows 200
-- ops:max-rows-read 400000
WITH x AS MATERIALIZED (
  SELECT DISTINCT s.id, s.receipt_number AS receipt FROM returns r JOIN sales s ON s.id = r.sale_id
  WHERE r.refund_currency IS NULL AND COALESCE(r.return_scope, 'customer') = 'customer' AND COALESCE(r.status, 'completed') <> 'cancelled' AND COALESCE(r.total_refund_usd, 0) > 0 AND s.sale_status <> 'awaiting_payment'
)
SELECT x.receipt, 'rung' AS step, datetime(s.created_at) AS at, json_extract(s.creation_snapshot_json, '$.sale_status') AS what, json_extract(s.creation_snapshot_json, '$.total_usd') AS total, json_extract(s.creation_snapshot_json, '$.amount_paid_usd') AS usd FROM x CROSS JOIN sales s ON s.id = x.id
UNION ALL
SELECT x.receipt, 'now', '9999', s.sale_status, s.total_usd, s.amount_paid_usd FROM x CROSS JOIN sales s ON s.id = x.id
UNION ALL
SELECT x.receipt, 'return', datetime(r.created_at), r.return_number, NULL, r.total_refund_usd FROM x CROSS JOIN returns r ON r.sale_id = x.id WHERE COALESCE(r.status, 'completed') <> 'cancelled'
UNION ALL
SELECT x.receipt, 'record', datetime(e.occurred_at), e.kind, NULL, NULL FROM x CROSS JOIN sale_record_events e ON e.sale_id = x.id
UNION ALL
SELECT x.receipt, 'log ' || COALESCE(a.action, ''), datetime(a.created_at),
  CASE WHEN json_valid(a.old_value) THEN COALESCE(json_extract(a.old_value, '$.sale_status'), json_extract(a.old_value, '$.status'), '') ELSE '' END || ' > ' || CASE WHEN json_valid(a.new_value) THEN COALESCE(json_extract(a.new_value, '$.sale_status'), json_extract(a.new_value, '$.status'), '') ELSE '' END,
  CASE WHEN json_valid(a.old_value) THEN json_extract(a.old_value, '$.amount_paid_usd') END, CASE WHEN json_valid(a.new_value) THEN json_extract(a.new_value, '$.amount_paid_usd') END
FROM x CROSS JOIN audit_logs a ON a.entity IN ('sale', 'sales') AND a.entity_id = CAST(x.id AS TEXT)
ORDER BY 1, 3
LIMIT 200
