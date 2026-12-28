-- migration-days-20261229: migration days and import states (counts only).
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 200000
SELECT (SELECT applied_at FROM d1_migrations WHERE name LIKE '0321%' LIMIT 1) AS a0321, (SELECT applied_at FROM d1_migrations WHERE name LIKE '0345%' LIMIT 1) AS a0345, (SELECT COUNT(*) FROM d1_migrations) AS applied,
 (SELECT json_group_object(status, n) FROM (SELECT status, COUNT(*) AS n FROM import_jobs GROUP BY status)) AS import_states
