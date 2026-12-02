-- f29-schema-names: read-only list of schema object names, to diff production against a database built from the repository's migrations (F29). Schema names only: no rows of any business table are read.
-- One row of scalars (no compound SELECT):
--   tables          every table name, space separated
--   indexes         every named index (automatic indexes left out), space separated
--   auto_indexes    how many automatic indexes (sqlite_autoindex_*) exist
--   triggers, views counts
-- Read cost: sqlite_master once.
-- Run it once per check, not on a schedule.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 20000
WITH have AS MATERIALIZED (
  SELECT name, type FROM sqlite_master ORDER BY name
)
SELECT
  (SELECT group_concat(name, ' ') FROM have WHERE type = 'table') AS tables,
  (SELECT group_concat(name, ' ') FROM have WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex%') AS indexes,
  (SELECT COUNT(*) FROM have WHERE type = 'index' AND name LIKE 'sqlite_autoindex%') AS auto_indexes,
  (SELECT COUNT(*) FROM have WHERE type = 'trigger') AS triggers,
  (SELECT COUNT(*) FROM have WHERE type = 'view') AS views
