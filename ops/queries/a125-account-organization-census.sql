-- a125-account-organization-census: before and after migration 0336 (accounts created before the organisation was seeded). Counts only: no names, no user ids, no organisation ids. One row.
-- Run it before the release and after it: the *_null columns read the broken state before and must all be 0 after (when organizations_total = 1).
-- ACCOUNTS (every account, deleted and inactive included, because a reactivated account must not come back without an organisation)
--   users_total, users_org_null, users_group_null            accounts, those with no organisation, those with no group
--   users_deleted_org_null, users_inactive_org_null          of the accounts with no organisation, the deleted ones and the inactive ones
--   users_active_org_null, admins_active_org_null            active, not deleted: the accounts that cannot see count tasks and counts today
-- ORGANISATIONS
--   organizations_total, organizations_active, groups_total, groups_default_active
--   migration_acts                                           1 when exactly one organisation exists (0336 changes accounts only then), else 0
-- TABLES THAT HOLD AN ORGANISATION THE MIGRATION CAN LEAVE UNREAD (the only tables with a nullable organisation column: users, inventory_check_sessions, inventory_check_approvals)
--   sessions_org_null, tasks_org_null, approvals_org_null    count rows filed under no organisation: nobody sees them once every account has one, so 0336 moves them
--   other tables: organization_groups.organization_id and branch_cutovers.organization_id are NOT NULL; transfer_runs and dataset_operations are not in the production schema (held migrations 0185, 0190)
-- Rows read (estimate): the users table once, the count sessions and approvals tables once each, the organisations and groups tables. With a few thousand count rows that is under 20,000.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 40000
WITH
u AS (
  SELECT COUNT(*) AS users_total,
         COALESCE(SUM(organization_id IS NULL), 0) AS users_org_null,
         COALESCE(SUM(organization_group_id IS NULL), 0) AS users_group_null,
         COALESCE(SUM(organization_id IS NULL AND deleted_at IS NOT NULL), 0) AS users_deleted_org_null,
         COALESCE(SUM(organization_id IS NULL AND COALESCE(is_active, 0) = 0), 0) AS users_inactive_org_null,
         COALESCE(SUM(organization_id IS NULL AND deleted_at IS NULL AND COALESCE(is_active, 0) = 1), 0) AS users_active_org_null
  FROM users
),
a AS (
  SELECT COUNT(*) AS admins_active_org_null
  FROM users x LEFT JOIN roles r ON r.id = x.role_id
  WHERE x.organization_id IS NULL AND x.deleted_at IS NULL AND COALESCE(x.is_active, 0) = 1 AND lower(trim(COALESCE(r.code, ''))) = 'admin'
),
o AS (
  SELECT COUNT(*) AS organizations_total, COALESCE(SUM(COALESCE(is_active, 0) = 1), 0) AS organizations_active, (COUNT(*) = 1) AS migration_acts FROM organizations
),
g AS (
  SELECT COUNT(*) AS groups_total, COALESCE(SUM(COALESCE(is_default, 0) = 1 AND COALESCE(is_active, 0) = 1), 0) AS groups_default_active FROM organization_groups
),
s AS (
  SELECT COALESCE(SUM(organization_id IS NULL), 0) AS sessions_org_null,
         COALESCE(SUM(organization_id IS NULL AND json_extract(scope_json, '$.membership') = 'task'), 0) AS tasks_org_null
  FROM inventory_check_sessions
),
p AS (SELECT COALESCE(SUM(organization_id IS NULL), 0) AS approvals_org_null FROM inventory_check_approvals)
SELECT u.*, a.*, o.*, g.*, s.*, p.* FROM u CROSS JOIN a CROSS JOIN o CROSS JOIN g CROSS JOIN s CROSS JOIN p;
