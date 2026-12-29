-- snapshot-window-count-20261229: Count of recent snapshots in a window (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 5000
SELECT count(*) AS rows_seen, min(created_at) AS first_at, max(created_at) AS last_at, sum(kind LIKE 'product.merge%' AND created_at>='2026-12-29 04:55:00' AND created_at<'2026-12-29 05:05:00') AS in_window, sum(kind LIKE 'product.merge%') AS of_kind FROM undo_snapshots WHERE id > (SELECT max(id)-800 FROM undo_snapshots)
