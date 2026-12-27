-- counts-m-3-20261227: figures for the night review (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 2000000
SELECT
 (SELECT COUNT(*) FROM (SELECT json_extract(u.payload_json,'$.keeperId') AS k FROM undo_snapshots u WHERE u.kind='product.merge' AND u.status='applied' AND json_valid(u.payload_json) GROUP BY k HAVING COUNT(*)>1)) AS kept_products_with_two_or_more_standing_merges,
 (SELECT COALESCE(SUM(n-1),0) FROM (SELECT COUNT(*) AS n FROM undo_snapshots u WHERE u.kind='product.merge' AND u.status='applied' AND json_valid(u.payload_json) GROUP BY json_extract(u.payload_json,'$.keeperId') HAVING COUNT(*)>1)) AS older_merges_behind_a_newer_one
;
