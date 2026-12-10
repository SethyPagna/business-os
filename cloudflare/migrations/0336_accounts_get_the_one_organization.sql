-- 0336: accounts created before the organisation was seeded get the one organisation (owner report A125, 10 Dec 2026).
-- Migration 0030 seeded the organisation and its default group but never gave them to the accounts that already existed, so those accounts hold organization_id NULL.
-- Every Inventory check reader fences rows by the viewer's own organisation (organization_id IS @organization), and NULL IS 1 is false: such an account sees no count task and no count filed under the organisation,
-- and is not counted as an approver. New accounts already get the organisation (routes/users.ts resolveDefaultOrg, lib/coreDataInvariants.ts), so only the old accounts need this.
-- This app is one Worker and one database per business with one organisation. The statements act ONLY when the database holds exactly one organisation; with none or several they change nothing (no owner is guessed).
-- What changes, all under that guard:
--   users: organization_id NULL becomes the organisation, organization_group_id NULL becomes its default group (default first, lowest id, active; the rule of resolveDefaultOrg). Deleted and inactive accounts are included, so a reactivated account does not come back blind.
--   inventory_check_sessions and inventory_check_approvals: a row filed under organization NULL (by an account that had none) moves to the organisation, or nobody would see it afterwards. A moved task becomes the organisation's highest task number plus its old number (so the order is kept, gaps stay, and the unique number index holds).
--   The four triggers that forbid changing those columns are dropped and recreated word for word around the move (the same drop and create 0316 does).
-- Every statement is safe to run twice: each UPDATE selects only rows still to change, each trigger is dropped if present and then created, so the whole file can simply be rerun after any stop.
-- PRE:  the columns this file reads exist (the four triggers are deliberately not required, so a rerun after a stop between the drops and the creates still starts); a failed check reads a malformed JSON path and aborts the file.
-- POST: with exactly one organisation, no account has organization_id NULL and no count session or approval is filed under NULL; the four triggers exist again.
-- Cost: rows written = accounts changed, once per column (a few accounts, so well under 20 rows), plus any count rows filed under NULL (none expected). No index or table is added; no ANALYZE. Append-only, LF-only.
-- Recovery: the Worker that runs before this reads the same columns, so rolling the Worker back needs no schema change and nothing here has to be undone. The migration is not reversed by a rollback and does not need to be.
--   Not recorded in d1_migrations (a partial apply, whatever statement it stopped after): rerun the whole file; it finishes the work and ends with the four triggers present. Check with SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN ('inventory_check_sessions_identity','inventory_check_sessions_task_no_fixed','inventory_check_approvals_identity','inventory_check_approvals_decided'); which must read 4.
--   A backup taken before this migration brings the accounts back without an organisation when restored; the restore gives them the organisation again (lib/backup.ts), and ops/queries/a125-account-organization-census.sql reads the state.

SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('users') WHERE name IN ('organization_id','organization_group_id')) = 2
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_sessions') WHERE name IN ('organization_id','task_no')) = 2
  AND (SELECT COUNT(*) FROM pragma_table_info('inventory_check_approvals') WHERE name = 'organization_id') = 1
THEN 1 ELSE json_extract('[]','$[accounts_organization_0336_pre]') END;

UPDATE users SET organization_id = (SELECT id FROM organizations)
  WHERE organization_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1;

UPDATE users SET organization_group_id = (SELECT g.id FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1 ORDER BY g.is_default DESC, g.id ASC LIMIT 1)
  WHERE organization_group_id IS NULL AND (SELECT COUNT(*) FROM organizations) = 1
    AND EXISTS (SELECT 1 FROM organization_groups g WHERE g.organization_id = (SELECT id FROM organizations) AND g.is_active = 1);

DROP TRIGGER IF EXISTS inventory_check_sessions_identity;
DROP TRIGGER IF EXISTS inventory_check_sessions_task_no_fixed;
DROP TRIGGER IF EXISTS inventory_check_approvals_identity;
DROP TRIGGER IF EXISTS inventory_check_approvals_decided;

UPDATE inventory_check_sessions SET organization_id = (SELECT id FROM organizations),
    task_no = (SELECT COALESCE(MAX(m.task_no),0) FROM inventory_check_sessions m WHERE m.organization_id = (SELECT id FROM organizations)) + task_no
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
