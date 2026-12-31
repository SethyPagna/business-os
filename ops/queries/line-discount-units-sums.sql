-- line-discount-units-sums: by month, the line discounts as the reports add them up and as the receipts show them. Sums only.
-- ops:min-rows 0
-- ops:max-rows 200
-- ops:max-rows-read 400000
SELECT substr(date(s.created_at, '+7 hours'), 1, 7) AS month, COUNT(*) AS lines, SUM(q <> 1) AS lines_of_several,
  ROUND(SUM(d), 2) AS shown_usd, ROUND(SUM(d * q), 2) AS real_usd, ROUND(SUM(d * (q - 1)), 2) AS missing_usd
FROM (SELECT sale_id, COALESCE(quantity, 0) AS q, COALESCE(product_discount_usd, 0) + COALESCE(manual_discount_usd, 0) AS d FROM sale_items) i
CROSS JOIN sales s ON s.id = i.sale_id
WHERE i.d > 0 AND COALESCE(NULLIF(s.sale_status, ''), 'completed') <> 'cancelled'
GROUP BY 1 ORDER BY 1 DESC
LIMIT 201
