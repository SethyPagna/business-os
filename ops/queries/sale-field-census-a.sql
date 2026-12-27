-- sale-field-census-a: counts of one text field on sales (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
WITH emptied AS (
  SELECT s.id, s.source_return_id, COALESCE(s.client_request_id,'') AS request_id, s.created_at,
    CASE WHEN s.notes='' THEN 1 ELSE 0 END AS is_empty
  FROM sales s WHERE s.notes='' OR s.notes IN ('Undo sale status update','Redo sale status update')
), group_changes AS (
  SELECT DISTINCT CAST(json_extract(m.value,'$.id') AS INTEGER) AS sale_id
  FROM undo_snapshots u, json_each(CASE WHEN json_valid(u.payload_json) THEN u.payload_json ELSE '{}' END,'$.members') m
  WHERE u.kind='sale.status.bulk'
    AND (TRIM(COALESCE(json_extract(m.value,'$.before.notes'),'')) NOT IN ('','Undo sale status update','Redo sale status update')
      OR TRIM(COALESCE(json_extract(m.value,'$.after.notes'),'')) NOT IN ('','Undo sale status update','Redo sale status update'))
), events AS (
  SELECT e.sale_id, COUNT(*) AS changes,
    SUM(CASE WHEN EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(e.changes_json) THEN e.changes_json ELSE '[]' END) f
      WHERE json_extract(f.value,'$.field')='notes'
        AND (TRIM(COALESCE(json_extract(f.value,'$.before.value'),'')) NOT IN ('','Undo sale status update','Redo sale status update')
          OR TRIM(COALESCE(json_extract(f.value,'$.after.value'),'')) NOT IN ('','Undo sale status update','Redo sale status update'))) THEN 1 ELSE 0 END) AS with_note
  FROM sale_record_events e WHERE e.sale_id IN (SELECT id FROM emptied) AND e.kind IN ('status_changed','cancelled','payment_changed','payment_settled') GROUP BY e.sale_id
), repairs AS (
  SELECT sale_id, before_json FROM sale_incident_recovery_members
  UNION ALL SELECT sale_id, before_json FROM sale_not_paid_stock_recovery_members
), placed AS (
  SELECT x.is_empty, CASE
    WHEN x.id IN (SELECT sale_id FROM group_changes) THEN 'from_group_change'
    WHEN COALESCE((SELECT with_note FROM events WHERE sale_id=x.id),0)>0 THEN 'from_sale_history'
    WHEN EXISTS (SELECT 1 FROM repairs r, json_tree(CASE WHEN json_valid(r.before_json) THEN r.before_json ELSE '{}' END) n
      WHERE r.sale_id=x.id AND n.key='notes' AND n.type='text' AND TRIM(n.value)<>'') THEN 'from_repair_copy'
    WHEN x.source_return_id IS NOT NULL THEN 'exchange_text'
    WHEN x.request_id LIKE 'stock-import-sale:%' THEN 'stock_sheet_text'
    WHEN x.request_id LIKE 'sales-import:%' THEN 'sales_file'
    WHEN x.created_at>='2026-09-09' AND COALESCE((SELECT changes FROM events WHERE sale_id=x.id),0)<=1 THEN 'nothing_was_lost'
    ELSE 'not_known' END AS place
  FROM emptied x
)
SELECT COUNT(*) AS sales_checked,
  COALESCE(SUM(is_empty),0) AS note_empty_now,
  COALESCE(SUM(1-is_empty),0) AS note_is_machine_text_now,
  COALESCE(SUM(place='from_group_change'),0) AS from_group_change,
  COALESCE(SUM(place='from_sale_history'),0) AS from_sale_history,
  COALESCE(SUM(place='from_repair_copy'),0) AS from_repair_copy,
  COALESCE(SUM(place='exchange_text'),0) AS exchange_text,
  COALESCE(SUM(place='stock_sheet_text'),0) AS stock_sheet_text,
  COALESCE(SUM(place='sales_file'),0) AS sales_file,
  COALESCE(SUM(place='nothing_was_lost'),0) AS nothing_was_lost,
  COALESCE(SUM(place='not_known'),0) AS not_known
FROM placed
