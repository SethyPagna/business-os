-- shift-census-b: row counts of four tables (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 90000
SELECT (SELECT COUNT(*) FROM sale_payment_events) AS event_rows, (SELECT COUNT(*) FROM sales WHERE payments_version=1) AS sales_of_version_1, (SELECT COUNT(*) FROM shift_close_figures) AS stored_closes, (SELECT COUNT(*) FROM shift_sessions WHERE closed_at IS NOT NULL) AS closed_shifts
