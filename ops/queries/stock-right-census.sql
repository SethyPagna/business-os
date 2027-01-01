-- stock-right-census: how many active accounts of each role may add stock, count, and finish a count. Counts only: no names, no ids. Read-only.
-- Judged as the Worker does (lib/permissions.ts): the account's own value of a key, else the role's; an administrator passes everything.
-- ops:min-rows 1
-- ops:max-rows 4
-- ops:max-rows-read 1200
WITH a AS (
  SELECT CASE WHEN lower(trim(COALESCE(r.code, ''))) IN ('admin', 'manager', 'employee') THEN lower(trim(r.code)) ELSE 'other' END AS role_kind,
    CASE WHEN json_valid(u.permissions) THEN u.permissions ELSE '{}' END AS up,
    CASE WHEN json_valid(r.permissions) THEN r.permissions ELSE '{}' END AS rp
  FROM users u LEFT JOIN roles r ON r.id = u.role_id
  WHERE u.deleted_at IS NULL AND COALESCE(u.is_active, 0) = 1
), b AS (
  SELECT role_kind,
    (role_kind = 'admin' OR COALESCE(json_type(up, '$.all'), json_type(rp, '$.all'), '') = 'true') AS adm,
    COALESCE(json_type(up, '$.inventory'), json_type(rp, '$.inventory'), '') AS inv,
    COALESCE(json_extract(up, '$.inventory'), json_extract(rp, '$.inventory'), '') AS inv_value,
    COALESCE(json_type(up, '$."inventory:adjust"'), json_type(rp, '$."inventory:adjust"'), '') AS adj,
    COALESCE(json_type(up, '$.inventory_checks'), json_type(rp, '$.inventory_checks'), '') AS cnt,
    COALESCE(json_type(up, '$."inventory_checks:view"'), json_type(rp, '$."inventory_checks:view"'), '') AS cnt_view,
    COALESCE(json_type(up, '$."inventory_checks:check"'), json_type(rp, '$."inventory_checks:check"'), '') AS cnt_check,
    COALESCE(json_type(up, '$.inventory_check_approve'), json_type(rp, '$.inventory_check_approve'), '') AS approve
  FROM a
)
SELECT role_kind, COUNT(*) AS accounts, SUM(adm) AS administrators,
  SUM(adm OR (inv = 'true' AND adj <> 'false')) AS may_add_stock,
  SUM(NOT adm AND inv_value = 'review' AND adj <> 'false') AS may_ask_to_add_stock,
  SUM(adm OR (cnt = 'true' AND cnt_view <> 'false' AND cnt_check <> 'false')) AS may_count,
  SUM(adm OR (cnt = 'true' AND cnt_view <> 'false' AND approve = 'true')) AS may_finish_a_count
FROM b GROUP BY role_kind ORDER BY role_kind;
