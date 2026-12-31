-- wholesale-zero-census: products and sale lines at a wholesale price of zero. Counts only.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 400000
SELECT p.*, m.*, l.* FROM (
 SELECT COUNT(*) AS products_on_sale,
  COALESCE(SUM(wholesale_price_usd>0),0) AS with_a_wholesale_price,
  COALESCE(SUM(wholesale_price_usd=0),0) AS wholesale_price_is_zero,
  COALESCE(SUM(wholesale_price_usd IS NULL),0) AS wholesale_price_is_empty,
  COALESCE(SUM(COALESCE(wholesale_price_usd,0)=0 AND wholesale_price_khr>0),0) AS wholesale_price_in_riel_only
 FROM products WHERE is_active=1
) p CROSS JOIN (
 SELECT COUNT(*) AS products_kept_in_a_merge,
  COALESCE(SUM(k.wholesale_price_usd=0),0) AS of_these_wholesale_price_is_zero,
  COALESCE(SUM(k.wholesale_price_usd IS NULL),0) AS of_these_wholesale_price_is_empty
 FROM products k WHERE k.is_active=1 AND k.id IN (
  SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.keeperId') END FROM undo_snapshots WHERE kind='product.merge')
) m CROSS JOIN (
 SELECT COUNT(*) AS sale_lines_at_the_wholesale_price,
  COALESCE(SUM(COALESCE(si.applied_price_usd,0)=0),0) AS of_these_sold_at_zero,
  COUNT(DISTINCT CASE WHEN COALESCE(si.applied_price_usd,0)=0 THEN si.sale_id END) AS sales_with_such_a_line
 FROM sale_items si CROSS JOIN sales s ON s.id=si.sale_id
 WHERE si.price_mode='wholesale' AND COALESCE(NULLIF(s.sale_status,''),'completed')<>'cancelled'
) l

