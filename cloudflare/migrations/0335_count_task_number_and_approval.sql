-- 0335: count tasks get a short running number and an approval state (owner asks A106 to A108, 4 Dec 2026).
-- Additive only: six nullable columns on inventory_check_sessions (the table keeps its rowid, nothing is rebuilt or dropped), a unique index per organisation, a numbering trigger and a guard that a set number never changes.
-- The Worker that runs today never names these columns, so it keeps working on the migrated schema; a task it issues is numbered by the trigger inside its own insert.
-- Recovery: the columns are read only by the new Worker; dropping nothing here means a rollback of the Worker needs no schema change.

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_check_sessions') WHERE name IN ('task_no','approval_state','waiting_at','approved_by','approved_by_name','approved_at')) = 0
  AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'inventory_check_sessions_task_no') = 0
THEN 1 ELSE json_extract('[]','$[count_task_number_0335_pre]') END;

ALTER TABLE inventory_check_sessions ADD COLUMN task_no INTEGER;
ALTER TABLE inventory_check_sessions ADD COLUMN approval_state TEXT CHECK(approval_state IS NULL OR approval_state IN ('waiting','approved'));
ALTER TABLE inventory_check_sessions ADD COLUMN waiting_at TEXT;
ALTER TABLE inventory_check_sessions ADD COLUMN approved_by INTEGER;
ALTER TABLE inventory_check_sessions ADD COLUMN approved_by_name TEXT;
ALTER TABLE inventory_check_sessions ADD COLUMN approved_at TEXT;

UPDATE inventory_check_sessions SET task_no = (SELECT COUNT(*) FROM inventory_check_sessions o
    WHERE json_extract(o.scope_json,'$.membership') = 'task' AND COALESCE(o.organization_id,0) = COALESCE(inventory_check_sessions.organization_id,0)
      AND (o.started_at < inventory_check_sessions.started_at OR (o.started_at = inventory_check_sessions.started_at AND o.id <= inventory_check_sessions.id)))
  WHERE json_extract(scope_json,'$.membership') = 'task' AND task_no IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS inventory_check_sessions_task_no ON inventory_check_sessions (COALESCE(organization_id,0), task_no) WHERE task_no IS NOT NULL;

CREATE TRIGGER inventory_check_sessions_task_no_assign AFTER INSERT ON inventory_check_sessions
WHEN NEW.task_no IS NULL AND json_extract(NEW.scope_json,'$.membership') = 'task'
BEGIN UPDATE inventory_check_sessions SET task_no = (SELECT COALESCE(MAX(m.task_no),0) + 1 FROM inventory_check_sessions m
    WHERE COALESCE(m.organization_id,0) = COALESCE(NEW.organization_id,0) AND m.task_no IS NOT NULL) WHERE id = NEW.id; END;

CREATE TRIGGER inventory_check_sessions_task_no_fixed BEFORE UPDATE OF task_no ON inventory_check_sessions
WHEN OLD.task_no IS NOT NULL AND NEW.task_no IS NOT OLD.task_no
BEGIN SELECT RAISE(ABORT,'inventory_check_task_no_immutable'); END;

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('inventory_check_sessions') WHERE name IN ('task_no','approval_state','waiting_at','approved_by','approved_by_name','approved_at')) = 6
  AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('inventory_check_sessions_task_no_assign','inventory_check_sessions_task_no_fixed')) = 2
  AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'inventory_check_sessions_task_no') = 1
  AND (SELECT COUNT(*) FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership') = 'task' AND task_no IS NULL) = 0
  AND (SELECT COUNT(*) FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership') IS NOT 'task' AND task_no IS NOT NULL) = 0
THEN 1 ELSE json_extract('[]','$[count_task_number_0335_post]') END;
