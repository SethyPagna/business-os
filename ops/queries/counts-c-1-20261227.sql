-- counts-c-1-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 4000000
SELECT
 (SELECT COUNT(*) FROM audit_logs WHERE entity='product' AND action='update' AND entity_id<>'bulk-price-adjust' AND json_valid(new_value)) AS product_edits_on_record,
 (SELECT COUNT(DISTINCT c.id) FROM audit_logs c JOIN audit_logs a ON a.entity='product' AND a.entity_id=c.entity_id AND a.action='update' AND a.user_id=c.user_id AND a.id<c.id AND julianday(c.created_at)-julianday(a.created_at)<=2
   WHERE c.entity='product' AND c.action='update' AND json_valid(c.old_value) AND json_valid(c.new_value) AND json_valid(a.old_value) AND json_valid(a.new_value)
   AND EXISTS(SELECT 1 FROM json_each(c.new_value) k WHERE json_type(a.new_value,'$."'||k.key||'"') IS NOT NULL AND json_extract(a.old_value,'$."'||k.key||'"') IS k.value AND json_extract(a.new_value,'$."'||k.key||'"') IS json_extract(c.old_value,'$."'||k.key||'"'))) AS edits_that_put_an_own_edit_back,
 (SELECT COUNT(DISTINCT c.id) FROM audit_logs c JOIN audit_logs a ON a.entity='product' AND a.entity_id=c.entity_id AND a.action='update' AND a.user_id=c.user_id AND a.id<c.id AND julianday(c.created_at)-julianday(a.created_at)<=2
   WHERE c.entity='product' AND c.action='update' AND json_valid(c.old_value) AND json_valid(c.new_value) AND json_valid(a.old_value) AND json_valid(a.new_value)
   AND EXISTS(SELECT 1 FROM json_each(c.new_value) k WHERE json_type(a.new_value,'$."'||k.key||'"') IS NOT NULL AND json_extract(a.old_value,'$."'||k.key||'"') IS k.value AND json_extract(a.new_value,'$."'||k.key||'"') IS json_extract(c.old_value,'$."'||k.key||'"'))
   AND EXISTS(SELECT 1 FROM json_each(c.new_value) m WHERE m.key IN ('selling_price_usd','wholesale_price_usd') AND json_type(a.new_value,'$."'||m.key||'"') IS NULL)) AS of_these_also_moved_a_price,
 (SELECT COUNT(DISTINCT c.id) FROM audit_logs c JOIN audit_logs a ON a.entity='product' AND a.entity_id=c.entity_id AND a.action='update' AND a.user_id=c.user_id AND a.id<c.id AND julianday(c.created_at)-julianday(a.created_at)<=2
   WHERE c.entity='product' AND c.action='update' AND json_valid(c.old_value) AND json_valid(c.new_value) AND json_valid(a.old_value) AND json_valid(a.new_value)
   AND EXISTS(SELECT 1 FROM json_each(c.new_value) k WHERE json_type(a.new_value,'$."'||k.key||'"') IS NOT NULL AND json_extract(a.old_value,'$."'||k.key||'"') IS k.value AND json_extract(a.new_value,'$."'||k.key||'"') IS json_extract(c.old_value,'$."'||k.key||'"'))
   AND EXISTS(SELECT 1 FROM audit_logs o WHERE o.entity='product' AND o.entity_id=c.entity_id AND o.action='cost_override' AND o.user_id=c.user_id AND ABS(julianday(o.created_at)-julianday(c.created_at))<=0.0001)
   AND NOT EXISTS(SELECT 1 FROM audit_logs o WHERE o.entity='product' AND o.entity_id=a.entity_id AND o.action='cost_override' AND o.user_id=a.user_id AND ABS(julianday(o.created_at)-julianday(a.created_at))<=0.0001 AND ABS(julianday(a.created_at)-julianday(c.created_at))>0.0002)) AS of_these_also_moved_a_cost
;
