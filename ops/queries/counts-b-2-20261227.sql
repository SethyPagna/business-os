-- counts-b-2-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM promotion_rules) AS promotions,
 (SELECT COUNT(*) FROM promotion_rules WHERE is_active=1 AND scope_type IN ('category','brand')) AS active_by_category_or_brand,
 (SELECT COUNT(*) FROM promotion_rules r WHERE r.is_active=1 AND r.scope_type='category' AND NOT EXISTS(SELECT 1 FROM products p WHERE p.is_active=1 AND (LOWER(TRIM(COALESCE(p.category,'')))=LOWER(TRIM(COALESCE(r.category,''))) OR INSTR('||'||REPLACE(REPLACE(LOWER(COALESCE(p.categories,'')),'|| ','||'),' ||','||')||'||','||'||LOWER(TRIM(COALESCE(r.category,'')))||'||')>0))) AS active_category_rules_without_a_product,
 (SELECT COUNT(*) FROM promotion_rules r WHERE r.is_active=1 AND r.scope_type='brand' AND NOT EXISTS(SELECT 1 FROM products p WHERE p.is_active=1 AND (LOWER(TRIM(COALESCE(p.brand,'')))=LOWER(TRIM(COALESCE(r.brand,''))) OR INSTR('||'||REPLACE(REPLACE(LOWER(COALESCE(p.brands,'')),'|| ','||'),' ||','||')||'||','||'||LOWER(TRIM(COALESCE(r.brand,'')))||'||')>0))) AS active_brand_rules_without_a_product
;
