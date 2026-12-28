-- job-kinds-20261228: jobs by kind and choice (counts only).
-- ops:min-rows 1
-- ops:max-rows 60
-- ops:max-rows-read 100000
SELECT type, status, COALESCE(CASE WHEN json_valid(policy_json) THEN json_extract(policy_json, '$.conflictMode') END, 'none') AS mode,
 COUNT(*) AS jobs, SUM(COALESCE(processed_rows, 0)) AS file_rows, MIN(substr(created_at, 1, 10)) AS first_day, MAX(substr(created_at, 1, 10)) AS last_day
FROM import_jobs GROUP BY 1, 2, 3 ORDER BY 1, 3, 2
