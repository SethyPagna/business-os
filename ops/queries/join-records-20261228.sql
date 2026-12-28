-- join-records-20261228: saved joins by kind and state (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 400000
WITH h AS MATERIALIZED (
  SELECT json_extract(undo_payload, '$.applier') AS applier, json_extract(undo_payload, '$.snapshot_id') AS snapshot_id, status, reversible
  FROM action_history WHERE json_valid(undo_payload)
), s AS MATERIALIZED (
  SELECT id, kind, status, created_at, json_valid(payload_json) AS readable, CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END AS payload
  FROM undo_snapshots WHERE kind IN ('product.merge', 'product.merge.bulk')
)
SELECT s.kind AS kind, s.status AS saved, h.status AS history, h.reversible AS reversible, s.readable AS readable,
  CASE WHEN json_extract(s.payload, '$.mergedStateFingerprint') IS NULL THEN 0 ELSE 1 END AS fingerprint,
  CASE WHEN json_type(s.payload, '$.costReviewOutcome') IS NULL AND COALESCE(json_extract(s.payload, '$.bulkClusterPlan.version'), 0) <> 3 THEN 0 ELSE 1 END AS newer_kind,
  COUNT(*) AS records, MAX(COALESCE(json_array_length(s.payload, '$.reversals'), 1)) AS most_pairs,
  MIN(substr(s.created_at, 1, 10)) AS first_day, MAX(substr(s.created_at, 1, 10)) AS last_day
FROM s LEFT JOIN h ON h.applier = s.kind AND h.snapshot_id = s.id
GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY 1, 7, 6, 2, 3
