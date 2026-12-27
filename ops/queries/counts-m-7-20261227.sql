-- counts-m-7-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM product_duplicate_dismissals) AS keep_both_decisions,
 (SELECT COUNT(*) FROM product_duplicate_dismissals d WHERE d.cluster_type='barcode'
   AND (SELECT COUNT(*) FROM products p WHERE p.is_active=1 AND COALESCE(p.is_group,0)=0 AND trim(COALESCE(p.barcode,''))=d.cluster_value
     AND EXISTS(SELECT 1 FROM products t WHERE t.id<>p.id AND t.is_active=1 AND COALESCE(t.is_group,0)=0 AND t.name_key=p.name_key AND trim(COALESCE(t.barcode,''))=d.cluster_value))>0) AS kept_pairs_of_equal_name_and_barcode_that_merge_duplicates_would_join,
 (SELECT COUNT(*) FROM product_duplicate_dismissals d WHERE d.cluster_type='barcode'
   AND EXISTS(SELECT 1 FROM products p WHERE p.is_active IS NOT 1 AND trim(COALESCE(p.barcode,''))=d.cluster_value AND julianday(p.updated_at)>julianday(d.dismissed_at)
     AND EXISTS(SELECT 1 FROM undo_snapshots u WHERE u.kind LIKE 'product.merge%' AND json_valid(u.payload_json) AND json_extract(u.payload_json,'$.dupId')=p.id))) AS kept_by_barcode_and_merged_afterwards
;
