-- counts-b-4-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 900000
SELECT
 (SELECT COUNT(*) FROM pending_actions WHERE section='products' AND entity_type='product' AND action_type='update') AS product_edits_sent_for_approval,
 (SELECT COUNT(*) FROM pending_actions WHERE section='products' AND entity_type='product' AND action_type='update' AND status='open') AS waiting_now,
 (SELECT COUNT(*) FROM pending_actions a JOIN products p ON p.id=a.entity_id WHERE a.section='products' AND a.entity_type='product' AND a.action_type='update' AND a.status='open' AND datetime(p.updated_at)>datetime(a.created_at)) AS waiting_and_blocked,
 (SELECT COUNT(*) FROM pending_actions WHERE section='products' AND entity_type='product' AND action_type='update' AND status='rejected') AS rejected
;
