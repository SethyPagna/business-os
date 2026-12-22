-- f29-sale-lines-per-product-census: how many sale lines the busiest products carry (counts only), to size a read that seeks every line of up to 100 asked products.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT (SELECT COUNT(*) FROM sale_items) AS sale_items_total,
       (SELECT COUNT(*) FROM (SELECT 1 FROM sale_items GROUP BY product_id)) AS products_with_lines,
       (SELECT COALESCE(SUM(n), 0) FROM (SELECT COUNT(*) AS n FROM sale_items GROUP BY product_id ORDER BY n DESC LIMIT 100)) AS top100_lines,
       (SELECT COALESCE(SUM(n), 0) FROM (SELECT COUNT(*) AS n FROM sale_items GROUP BY product_id ORDER BY n DESC LIMIT 20)) AS top20_lines,
       (SELECT COALESCE(MAX(n), 0) FROM (SELECT COUNT(*) AS n FROM sale_items GROUP BY product_id)) AS top1_lines;
