-- f29-read-shape-census-20261202: two production shapes the Free-fit reads lane (F29) needs before it trusts its seed measurements.
-- Read-only, one row of counts (no name, phone, id or amount is returned).
--   lots_total / lots_with_supplier_id / lots_name_only / lots_no_supplier   how stock lots carry their supplier: the stock-in invoice report's supplier list reads
--                           every name-only lot (supplier_id NULL, a non-blank supplier_name); the seed world has none.
--   name_only_distinct_keys the distinct normalized names among those lots (what a one-row-per-name read would cost).
--   lots_received_365d      lots received in the last 365 days (the report's widest dated window).
--   top_customer_lines_365d / second_customer_lines_365d / top_customer_sales_365d   the busiest customers' sale lines in 365 days: the customer report pages a
--                           customer's own lines, so its cost follows this figure (a walk-in customer can hold most of a year).
--   lines_without_customer_365d / lines_total_365d   the rest of the year's lines, for scale.
-- Cost: one pass over product_batches, one pass over the year's sales and their lines.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
WITH lots AS MATERIALIZED (
  SELECT
    COUNT(*) AS lots_total,
    SUM(CASE WHEN supplier_id IS NOT NULL THEN 1 ELSE 0 END) AS lots_with_supplier_id,
    SUM(CASE WHEN supplier_id IS NULL AND trim(COALESCE(supplier_name, '')) <> '' THEN 1 ELSE 0 END) AS lots_name_only,
    SUM(CASE WHEN supplier_id IS NULL AND trim(COALESCE(supplier_name, '')) = '' THEN 1 ELSE 0 END) AS lots_no_supplier,
    COUNT(DISTINCT CASE WHEN supplier_id IS NULL AND trim(COALESCE(supplier_name, '')) <> '' THEN lower(trim(supplier_name)) END) AS name_only_distinct_keys,
    SUM(CASE WHEN received_at >= datetime('now', '-365 days') THEN 1 ELSE 0 END) AS lots_received_365d
  FROM product_batches
),
per AS MATERIALIZED (
  SELECT s.customer_id AS c, COUNT(*) AS n, COUNT(DISTINCT s.id) AS sales
  FROM sales s JOIN sale_items si ON si.sale_id = s.id
  WHERE s.created_at >= datetime('now', '-365 days')
  GROUP BY s.customer_id
)
SELECT
  lots.lots_total, lots.lots_with_supplier_id, lots.lots_name_only, lots.lots_no_supplier, lots.name_only_distinct_keys, lots.lots_received_365d,
  COALESCE((SELECT n FROM per WHERE c IS NOT NULL ORDER BY n DESC LIMIT 1), 0) AS top_customer_lines_365d,
  COALESCE((SELECT n FROM per WHERE c IS NOT NULL ORDER BY n DESC LIMIT 1 OFFSET 1), 0) AS second_customer_lines_365d,
  COALESCE((SELECT sales FROM per WHERE c IS NOT NULL ORDER BY n DESC LIMIT 1), 0) AS top_customer_sales_365d,
  COALESCE((SELECT n FROM per WHERE c IS NULL), 0) AS lines_without_customer_365d,
  COALESCE((SELECT SUM(n) FROM per), 0) AS lines_total_365d
FROM lots
