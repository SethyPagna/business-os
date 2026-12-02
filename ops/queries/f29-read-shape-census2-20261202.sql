-- f29-read-shape-census2-20261202: date shapes that decide two fallbacks of the Free-fit reads lane (F29).
-- Read-only, one row of counts (no name, id or amount is returned).
--   movements_total            all stock movements (the stock-in sessions list reads about two rows per movement).
--   movements_date_null / movements_date_blank / movements_date_odd   movements whose created_at is NULL, empty, or does not start with YYYY-MM-DD:
--                              a legacy stock-in session built from such a movement makes the sessions list fall back to its old whole-history read.
--   lots_received_null / lots_received_blank / lots_received_odd       stock lots whose received_at is NULL, empty, or does not start with YYYY-MM-DD:
--                              the stock-in invoice report keeps empty-date lots out of a dated window (the guard restored in 6.0.3187).
-- Cost: one pass over inventory_movements and one over product_batches.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT
  (SELECT COUNT(*) FROM inventory_movements) AS movements_total,
  (SELECT COUNT(*) FROM inventory_movements WHERE created_at IS NULL) AS movements_date_null,
  (SELECT COUNT(*) FROM inventory_movements WHERE created_at = '') AS movements_date_blank,
  (SELECT COUNT(*) FROM inventory_movements WHERE created_at IS NOT NULL AND created_at <> '' AND created_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*') AS movements_date_odd,
  (SELECT COUNT(*) FROM product_batches WHERE received_at IS NULL) AS lots_received_null,
  (SELECT COUNT(*) FROM product_batches WHERE received_at = '') AS lots_received_blank,
  (SELECT COUNT(*) FROM product_batches WHERE received_at IS NOT NULL AND received_at <> '' AND received_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*') AS lots_received_odd
