-- discount-day-edge-counts: how many active products have a product discount
-- whose date-only start or end falls on today's shop date or later. Sizes the
-- visible effect of reading date-only discount bounds as whole shop days
-- (00:00 on the start date through the end of the end date, UTC+7) instead of
-- UTC midnight. Counts only: no ids, names or prices. Read-only; one row.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 19038
SELECT
  COUNT(*) AS active_products,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 THEN 1 ELSE 0 END), 0) AS discount_enabled,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND COALESCE(trim(discount_ends_at), '') <> '' THEN 1 ELSE 0 END), 0) AS with_end_date,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND length(trim(discount_ends_at)) = 10 AND trim(discount_ends_at) = date('now', '+7 hours') THEN 1 ELSE 0 END), 0) AS ends_today,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND length(trim(discount_ends_at)) = 10 AND trim(discount_ends_at) > date('now', '+7 hours') THEN 1 ELSE 0 END), 0) AS ends_later,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND length(trim(discount_ends_at)) > 10 THEN 1 ELSE 0 END), 0) AS end_has_time,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND length(trim(discount_starts_at)) = 10 AND trim(discount_starts_at) = date('now', '+7 hours') THEN 1 ELSE 0 END), 0) AS starts_today,
  COALESCE(SUM(CASE WHEN discount_enabled = 1 AND length(trim(discount_starts_at)) = 10 AND trim(discount_starts_at) > date('now', '+7 hours') THEN 1 ELSE 0 END), 0) AS starts_later
FROM products
WHERE is_active = 1
