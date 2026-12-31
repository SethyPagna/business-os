-- line-discount-units-census: how many sale lines hold a discount for one unit and how many for the whole line. Counts only.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
SELECT
 COALESCE(SUM(d>0),0) AS lines_with_a_discount,
 COALESCE(SUM(d>0 AND q<>1),0) AS of_these_not_one_unit,
 COALESCE(SUM(per_unit),0) AS stored_for_one_unit_shown_too_low,
 COALESCE(SUM(per_unit AND own_record),0) AS of_these_sold_in_this_app_with_a_price_record,
 COALESCE(SUM(per_unit AND d*(q-1)>=1),0) AS of_these_too_low_by_a_dollar_or_more,
 COALESCE(SUM(per_line),0) AS stored_for_the_whole_line_shown_right,
 COALESCE(SUM(d>0 AND q<>1 AND NOT per_unit AND NOT per_line),0) AS fits_neither,
 COALESCE(SUM(d=0 AND cut>tol),0) AS sold_below_the_price_without_a_discount_stored,
 COUNT(DISTINCT CASE WHEN per_unit THEN sale_id END) AS sales_shown_too_low,
 COUNT(DISTINCT CASE WHEN per_unit THEN day END) AS days_shown_too_low
FROM (
 SELECT sale_id, day, q, d, cut, tol, own_record,
  (d>0 AND q<>1 AND ABS(d*q-cut)<=tol) AS per_unit,
  (d>0 AND q<>1 AND ABS(d*q-cut)>tol AND ABS(d-cut)<=tol) AS per_line
 FROM (
  SELECT si.sale_id AS sale_id, date(s.created_at,'+7 hours') AS day, COALESCE(si.quantity,0) AS q,
   COALESCE(si.product_discount_usd,0)+COALESCE(si.manual_discount_usd,0) AS d,
   (CASE WHEN COALESCE(si.base_price_usd,0)>0 THEN si.base_price_usd+COALESCE(si.product_discount_usd,0) ELSE COALESCE(si.applied_price_usd,0) END)*COALESCE(si.quantity,0)-COALESCE(si.total_usd,0) AS cut,
   0.005+0.0001*COALESCE(si.quantity,0) AS tol,
   (si.pricing_snapshot_json IS NOT NULL) AS own_record
  FROM sale_items si CROSS JOIN sales s ON s.id=si.sale_id
  WHERE COALESCE(NULLIF(s.sale_status,''),'completed')<>'cancelled'))

