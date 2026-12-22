-- f29-release-facts: read-only facts the release review asked for (F29). Flags and counts only: no names, ids or customer data.
-- One row of scalars (no compound SELECT):
--   read_switches            the stored switch states (system_flags key read_switches), as text; NULL = never set (every switch off)
--   data_epoch               the stored data epoch (system_flags key data_epoch), as text
--   movements_total          inventory_movements rows
--   movements_7d, movements_30d   rows created in the last 7 and 30 days (growth per day = these divided by 7 and 30)
--   movements_first_day      the oldest created_at date
--   sales_daily_days         stored sales days (sales_daily_totals rows); 0 while the stored totals have never run
-- Read cost: inventory_movements once, sales_daily_totals once, system_flags by key.
-- Run it once, not on a schedule.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 120000
WITH m AS MATERIALIZED (
  SELECT COUNT(*) AS total,
         SUM(CASE WHEN created_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS d7,
         SUM(CASE WHEN created_at >= datetime('now', '-30 days') THEN 1 ELSE 0 END) AS d30,
         MIN(substr(created_at, 1, 10)) AS first_day
  FROM inventory_movements
)
SELECT
  (SELECT value FROM system_flags WHERE key = 'read_switches') AS read_switches,
  (SELECT value FROM system_flags WHERE key = 'data_epoch') AS data_epoch,
  (SELECT total FROM m) AS movements_total,
  (SELECT d7 FROM m) AS movements_7d,
  (SELECT d30 FROM m) AS movements_30d,
  (SELECT first_day FROM m) AS movements_first_day,
  (SELECT COUNT(*) FROM sales_daily_totals) AS sales_daily_days
