-- rule-scope-counts-20261229: Counts of rules by scope (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 5000
SELECT count(*) AS rules, sum(is_active=1) AS active, sum(is_active=1 AND (ends_at IS NULL OR ends_at='' OR ends_at>=date('now'))) AS running_or_planned, sum(is_active=1 AND trim(coalesce(category,''))<>'') AS active_by_group_a, sum(is_active=1 AND trim(coalesce(brand,''))<>'') AS active_by_group_b, sum(trim(coalesce(category,''))<>'' OR trim(coalesce(brand,''))<>'') AS any_by_group FROM promotion_rules
