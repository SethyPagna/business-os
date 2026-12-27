-- sale-field-census-c: counts of changes per month for one text field on sales (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 900000
WITH emptied AS (
  SELECT id, created_at, COALESCE(updated_at,created_at) AS changed_at FROM sales WHERE notes=''
), events AS (
  SELECT sale_id, SUM(kind IN ('status_changed','cancelled')) AS changes, SUM(kind IN ('payment_changed','payment_settled')) AS payments
  FROM sale_record_events WHERE via='apply' AND sale_id IN (SELECT id FROM emptied) GROUP BY sale_id
), history AS (
  SELECT CAST(a.entity_id AS INTEGER) AS sale_id,
    SUM(a.action='update' AND json_valid(a.details) AND json_extract(CASE WHEN json_valid(a.details) THEN a.details ELSE '{}' END,'$.newStatus') IS NOT NULL) AS changes,
    SUM(a.action='sale_settlement') AS payments
  FROM emptied e CROSS JOIN audit_logs a ON a.entity='sale' AND a.entity_id IN (CAST(e.id AS TEXT),e.id||'.0') GROUP BY CAST(a.entity_id AS INTEGER)
), traced AS (
  SELECT e.id, substr(e.created_at,1,7) AS made_month, substr(e.changed_at,1,7) AS last_change_month,
    e.created_at<'2026-09-09' AS made_before_events,
    MAX(COALESCE(v.changes,0),COALESCE(h.changes,0)-COALESCE(h.payments,0)) AS status_changes,
    MAX(COALESCE(v.payments,0),COALESCE(h.payments,0)) AS payments,
    (SELECT COUNT(*) FROM sale_bulk_members m WHERE m.sale_id=e.id) AS group_changes,
    ABS(strftime('%s',e.changed_at)-strftime('%s',e.created_at))<=60 AS never_changed,
    datetime(e.changed_at)>=datetime('now','-7 days') AS last_change_in_7_days
  FROM emptied e LEFT JOIN events v ON v.sale_id=e.id LEFT JOIN history h ON h.sale_id=e.id
)
SELECT made_month, last_change_month, made_before_events, status_changes, payments, group_changes, never_changed, last_change_in_7_days, COUNT(*) AS sales
FROM traced
GROUP BY made_month, last_change_month, made_before_events, status_changes, payments, group_changes, never_changed, last_change_in_7_days
ORDER BY made_month, last_change_month, status_changes
