-- history-snapshot-pairs-20261227: History rows and their saved details agree (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 60
WITH h AS (
  SELECT id, status, reversible, created_by_id, CASE WHEN json_valid(undo_payload) THEN undo_payload ELSE '{}' END AS p FROM action_history
)
SELECT COALESCE(json_extract(h.p,'$.applier'),'none') AS kind, COUNT(*) AS n, SUM(h.reversible = 1) AS open_rows,
  SUM(s.created_by_id IS NOT h.created_by_id AND h.reversible = 1) AS author_text_differs, 0 AS other
FROM h JOIN undo_snapshots s ON s.id = json_extract(h.p,'$.snapshot_id') GROUP BY 1
UNION ALL
SELECT 'bulk_operations_redoable', COUNT(*), SUM(h.reversible = 1), 0, SUM(json_extract(o.request_json,'$.skip_stock') = 1)
FROM sale_bulk_operations o JOIN action_history h ON h.id = o.history_id WHERE h.status = 'redoable'
UNION ALL
SELECT 'line_edits', COUNT(*), SUM(h.reversible = 1), 0, SUM(json_type(h.p,'$.requires_supplier_edit') IS NULL)
FROM h WHERE json_extract(h.p,'$.applier') = 'stock.session_line_edit'
