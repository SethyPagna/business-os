-- 0336: accounts created before the organisation was seeded get the one organisation (owner report A125, 10 Dec 2026).
-- Migration 0030 seeded the organisation and its default group but never gave them to the accounts that already existed, so those accounts hold organization_id NULL.
-- Every Inventory check reader fences rows by the viewer's own organisation (organization_id IS @organization), and NULL IS 1 is false: such an account sees no count task and no count filed under the organisation,
-- and is not counted as an approver. New accounts already get the organisation (routes/users.ts resolveDefaultOrg, lib/coreDataInvariants.ts), so only the old accounts need this.
-- This app is one Worker and one database per business with one organisation. The statements act ONLY when the database holds exactly one organisation; with none or several they change nothing (no owner is guessed).
-- What changes, all under that guard:
--   users: organization_id NULL becomes the organisation, organization_group_id NULL becomes its default group (default first, lowest id, active; the rule of resolveDefaultOrg). Deleted and inactive accounts are included, so a reactivated account does not come back blind.
--   inventory_check_sessions and inventory_check_approvals: a row filed under organization NULL (by an account that had none) moves to the organisation, or nobody would see it afterwards. A moved task gets the next free task numbers of the organisation, in its old order, so the unique number index holds.
--   The four triggers that forbid changing those columns are dropped and recreated word for word around the move (the same drop and create 0316 does).
-- PRE:  exactly the schema this file reads exists (the users columns, the count tables and the four triggers); a failed check reads a malformed JSON path and aborts the file.
-- POST: with exactly one organisation, no account has organization_id NULL and no count session or approval is filed under NULL; the four triggers exist again.
-- Cost: rows written = accounts changed, once per column (a few accounts, so well under 20 rows), plus any count rows filed under NULL (none expected). No index or table is added; no ANALYZE. Append-only, LF-only.
-- Recovery: the Worker that runs before this reads the same columns, so rolling the Worker back needs no schema change and nothing here has to be undone. The migration is not reversed by a rollback and does not need to be.
--   Not recorded in d1_migrations (a partial apply): run SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('inventory_check_sessions_identity','inventory_check_sessions_task_no_fixed','inventory_check_approvals_identity','inventory_check_approvals_decided'); for each name that is missing run its CREATE TRIGGER from 0259, 0335, 0316 and 0286, then rerun the file.

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('users') WHERE name IN ('organization_id','organization_group_id')) = 2
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_sessions') WHERE name IN ('organization_id','task_no')) = 2
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_approvals') WHERE name = 'organization_id') = 1
  AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('inventory_check_sessions_identity','inventory_check_sessions_task_no_fixed','inventory_check_approvals_identity','inventory_check_approvals_decided')) = 4
THEN 1 ELSE json_extract('[]','$[accounts_organization_0336_pre]') END;

UPDATE users SET organization_id = (SELECT id FROM organizations)
  WHERE organization_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1;

UPDATE users SET organization_group_id = (SELECT g.id FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1 ORDER BY g.is_default DESC, g.id ASC LIMIT 1)
  WHERE organization_group_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1
    AND EXISTS (SELECT 1 FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1);

DROP TRIGGER inventory_check_sessions_identity;
DROP TRIGGER inventory_check_sessions_task_no_fixed;
DROP TRIGGER inventory_check_approvals_identity;
DROP TRIGGER inventory_check_approvals_decided;

UPDATE inventory_check_sessions SET task_no = -task_no
  WHERE organization_id IS NULL AND task_no IS NOT NULL AND (SELECT COUNT(*) FROM organizations) = 1;

UPDATE inventory_check_sessions SET organization_id = (SELECT id FROM organizations),
    task_no = (SELECT COALESCE(MAX(m.task_no),0) FROM inventory_check_sessions m WHERE m.organization_id = (SELECT id FROM organizations)) - task_no
  WHERE organization_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1;

UPDATE inventory_check_approvals SET organization_id = (SELECT id FROM organizations)
  WHERE organization_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1;

CREATE TRIGGER inventory_check_sessions_identity BEFORE UPDATE OF
  id,organization_id,branch_id,created_by,title,scope_json,started_at ON inventory_check_sessions
BEGIN SELECT RAISE(ABORT,'inventory_check_baseline_immutable'); END;

CREATE TRIGGER inventory_check_sessions_task_no_fixed BEFORE UPDATE OF task_no ON inventory_check_sessions
WHEN OLD.task_no IS NOT NULL AND NEW.task_no IS NOT OLD.task_no
BEGIN SELECT RAISE(ABORT,'inventory_check_task_no_immutable'); END;

CREATE TRIGGER inventory_check_approvals_identity BEFORE UPDATE OF
  session_id,organization_id,branch_id,lines,submitted_by,submitted_at,baselines_json,line_set_json ON inventory_check_approvals
BEGIN SELECT RAISE(ABORT,'inventory_check_approval_immutable'); END;

CREATE TRIGGER inventory_check_approvals_decided BEFORE UPDATE ON inventory_check_approvals
WHEN OLD.status <> 'pending'
BEGIN SELECT RAISE(ABORT,'inventory_check_approval_immutable'); END;

SELECT CASE WHEN (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('inventory_check_sessions_identity','inventory_check_sessions_task_no_fixed','inventory_check_approvals_identity','inventory_check_approvals_decided')) = 4
  AND ((SELECT COUNT(*) FROM organizations) <> 1
    OR ((SELECT COUNT(*) FROM users WHERE organization_id IS NULL) = 0
      AND (SELECT COUNT(*) FROM inventory_check_sessions WHERE organization_id IS NULL) = 0
      AND (SELECT COUNT(*) FROM inventory_check_approvals WHERE organization_id IS NULL) = 0))
THEN 1 ELSE json_extract('[]','$[accounts_organization_0336_post]') END;
