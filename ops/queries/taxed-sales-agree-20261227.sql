-- taxed-sales-agree-20261227: Tax of a sale and its lines agree (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT (SELECT COUNT(*) FROM sales WHERE tax_usd <> 0) AS taxed_sales,
 (SELECT COUNT(*) FROM sales s WHERE s.tax_usd <> 0 AND EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id AND json_valid(si.pricing_snapshot_json) AND json_extract(si.pricing_snapshot_json,'$.allocation_context.tax_usd') <> s.tax_usd)) AS taxed_lines_differ,
 (SELECT COUNT(*) FROM undo_snapshots u JOIN sales s ON s.id = json_extract(u.payload_json,'$.saleId') WHERE u.kind = 'sale.add_items' AND u.status = 'applied' AND json_type(u.payload_json,'$.moneyBefore.tax_usd') IS NULL AND s.tax_usd <> 0) AS older_additions_taxed
