-- a135-predeploy: run just before and just after the release whose migrations stop inserting the first shop's rows. Compare the two rows: every column must be equal, except migrations_applied and last_migration, which rise by the release's new migrations. One row, read only.
-- ORGANISATIONS
--   organizations_total, organizations_active  all of them, and those switched on
--   organizations_owning_users                 those with at least one account (deleted and inactive accounts count)
--   public_ids, slugs                          one place per organisation, joined with ',' in id order; an empty place is a missing value
-- ACCOUNTS
--   users_total, users_org_null                every account, and those with no organisation
-- EXPENSES CARRIED OVER FROM THE OLD SYSTEM (fees.created_by_name is exactly 'Old system')
--   old_system_fees, old_system_usd, old_system_khr   how many, and their two totals
-- MIGRATIONS
--   migrations_applied, last_migration         how many are recorded, and the highest name
-- Rows read (estimate): the fees and users tables once each, the migration list twice, the organisations table a few times. The read-budget seed measures 4,724, with and without ANALYZE.
-- ops:min-rows 1
-- ops:max-rows 1
-- ops:max-rows-read 40000
WITH
o AS (
  SELECT COUNT(*) AS organizations_total,
         COALESCE(SUM(COALESCE(is_active, 0) = 1), 0) AS organizations_active,
         COALESCE(SUM(id IN (SELECT organization_id FROM users WHERE organization_id IS NOT NULL)), 0) AS organizations_owning_users
  FROM organizations
),
l AS (
  SELECT COALESCE((SELECT group_concat(v, ',') FROM (SELECT COALESCE(public_id, '') AS v FROM organizations ORDER BY id)), '') AS public_ids,
         COALESCE((SELECT group_concat(v, ',') FROM (SELECT COALESCE(slug, '') AS v FROM organizations ORDER BY id)), '') AS slugs
),
u AS (
  SELECT COUNT(*) AS users_total, COALESCE(SUM(organization_id IS NULL), 0) AS users_org_null FROM users
),
f AS (
  SELECT COUNT(*) AS old_system_fees,
         COALESCE(SUM(amount_usd), 0) AS old_system_usd,
         COALESCE(SUM(amount_khr), 0) AS old_system_khr
  FROM fees WHERE created_by_name = 'Old system'
),
m AS (
  SELECT COUNT(*) AS migrations_applied, COALESCE(MAX(name), '') AS last_migration FROM d1_migrations
)
SELECT o.*, l.*, u.*, f.*, m.* FROM o CROSS JOIN l CROSS JOIN u CROSS JOIN f CROSS JOIN m;
