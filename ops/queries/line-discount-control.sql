-- Read only. The 994 lines: the discount as one unit (before), as units x stored, and as the report counts it now.
-- ops:min-rows 0
-- ops:max-rows 200
-- ops:max-rows-read 400000
WITH d AS (SELECT si.id,si.quantity q,COALESCE(si.product_discount_usd,0)+COALESCE(si.manual_discount_usd,0) one,si.total_usd t,
    COALESCE(NULLIF(si.base_price_usd,0)+COALESCE(si.product_discount_usd,0),si.applied_price_usd) was,substr(datetime(s.created_at,'+7 hours'),1,7) month
  FROM sale_items si JOIN sales s ON s.id=si.sale_id
  WHERE COALESCE(si.product_discount_usd,0)+COALESCE(si.manual_discount_usd,0)>0 AND COALESCE(s.sale_status,'completed')<>'cancelled'),
e AS (SELECT *,one*q each,(CASE WHEN ABS(ROUND(was,2)-was)<=0.0002 THEN ROUND(was,2) ELSE was END)*q-t amount FROM d),
f AS (SELECT *,CASE WHEN t IS NULL OR was IS NULL OR was<=0 THEN each
    WHEN (ABS(amount-each)<=0.005*q AND 2*amount>each) OR (ABS(amount-one)<=0.005*q AND 2*amount>one) THEN amount ELSE each END now FROM e)
SELECT month,COUNT(*) lines,SUM(q<>1) of_several,ROUND(SUM(one),2) before,ROUND(SUM(each),2) times_units,ROUND(SUM(now),2) now,SUM(ABS(now-each)>0.005*q+0.005) apart FROM f GROUP BY month ORDER BY month
