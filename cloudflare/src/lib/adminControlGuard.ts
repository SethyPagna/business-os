import type { D1Compat } from './db'
import { isAdminControlUser } from './permissions'

// The last-administrator guard (FX-sec2, 27 Sep 2026).
//
// Administrator control comes from the admin role or an effective `all` grant
// (lib/permissions.ts isAdminControlUser), never from the username. So a role
// change, a permission change, a deactivation or deletion, or an edit to a
// custom role the remaining administrators hold could leave NO active account
// with administrator control -- and nothing in the app could repair that,
// because every user and role route requires administrator control (the
// refuter's probe: the sole owner moved to Employee, then 403 on everything).
//
// Every writer of those fields (routes/users.ts PUT /users/:id, PUT
// /roles/:id) passes its proposed change through planAdminControlWrite():
//   - a change that would leave zero ACTIVE, non-deleted administrators is
//     refused before anything is written: 409 `code: 'last_admin_required'`;
//   - otherwise the writer appends the returned `guards` to its own D1 batch,
//     AFTER its write. Inside that same transaction the first re-checks that
//     one administrator this plan counted (the witness) still has exactly the
//     status, role and grants the plan saw, so two administrators demoting
//     each other at the same moment cannot both succeed. The second re-checks
//     what decided who becomes an administrator: the role a person is put
//     into, or the people who hold a role that gains full control. Without it
//     the two edits sent together made an administrator and neither had asked
//     for the password. A failed re-check aborts the whole batch;
//     isAdminControlGuardAbort() and isAdminControlChanged() recognise it.

export const LAST_ADMIN_REQUIRED_CODE = 'last_admin_required'
export const LAST_ADMIN_REQUIRED_ERROR = 'This change would leave no active administrator. Give another active user the admin role first. No changes were saved.'

export function lastAdminRequiredBody() {
  return { success: false as const, error: LAST_ADMIN_REQUIRED_ERROR, code: LAST_ADMIN_REQUIRED_CODE }
}

export const ADMIN_CONTROL_CHANGED_CODE = 'admin_control_changed'

export function adminControlChangedBody() {
  return { success: false as const, error: 'The role or its people changed at the same moment. Check them and save again. No data was changed.', code: ADMIN_CONTROL_CHANGED_CODE }
}

export const ROLE_MISSING_CODE = 'role_missing'

export function roleMissingBody() {
  return { success: false as const, error: 'Selected role no longer exists. No data was changed.', code: ROLE_MISSING_CODE }
}

export function isAdminControlChanged(error: unknown): boolean {
  return String(error instanceof Error ? error.message : error).includes(ADMIN_CONTROL_CHANGED_CODE)
}

export function isAdminControlGuardAbort(error: unknown): boolean {
  return /malformed JSON|last_admin_required/i.test(error instanceof Error ? error.message : String(error))
}

// Values are passed exactly as the writer binds them, so the witness re-check
// compares against what the batch really stores.
export type AdminControlChange =
  | { user: { id: number | string; roleId: unknown; roleWas?: unknown; permissions: string; active: boolean } }
  | { role: { id: number | string; permissions: string } }

type AdminRow = {
  id: number
  role_id: unknown
  permissions: string | null
  role_code: string | null
  role_permissions: string | null
}

export type AdminControlPlan =
  | { refusal: ReturnType<typeof lastAdminRequiredBody> | ReturnType<typeof roleMissingBody> }
  // newAdmin: somebody who is no active administrator now would be one after the write (a raise, a role that gains `all`, an
  // administrator let back in). routes/users.ts asks for the actor's own password before such a write.
  // noLongerAdmin: the active administrators who would be none after it. Their sign-ins end with the write, for an administrator's
  // device was never asked for approval.
  | { guards: Array<{ sql: string; params: Record<string, unknown> }>; newAdmin: boolean; noLongerAdmin: number[] }

const WITNESS_SQL = `SELECT CASE WHEN EXISTS (
  SELECT 1 FROM users w LEFT JOIN roles wr ON wr.id = w.role_id
  WHERE w.id = @id AND w.is_active = 1 AND w.deleted_at IS NULL
    AND w.role_id IS @role_id AND w.permissions IS @permissions
    AND wr.code IS @role_code AND wr.permissions IS @role_permissions
) THEN 1 ELSE json('${LAST_ADMIN_REQUIRED_CODE}') END`

// The bad path is the error's own text ("bad JSON path: 'admin_control_changed'"), so it is told apart from the one above.
const CHANGED = `json_extract('{}', '${ADMIN_CONTROL_CHANGED_CODE}')`
const ROLE_AS_READ_SQL = `SELECT CASE WHEN EXISTS (
  SELECT 1 FROM roles WHERE id = @id AND code IS @code AND permissions IS @permissions
) THEN 1 ELSE ${CHANGED} END`
const HOLDERS_AS_READ_SQL = `SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM users u WHERE u.role_id = @id AND u.is_active = 1 AND u.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM json_each(@holders) h WHERE json_extract(h.value, '$.id') = u.id AND json_extract(h.value, '$.permissions') IS u.permissions)
) THEN 1 ELSE ${CHANGED} END`

export async function planAdminControlWrite(db: D1Compat, change: AdminControlChange): Promise<AdminControlPlan> {
  // Only ACTIVE, non-deleted accounts can sign in and act (lib/auth.ts).
  const rows = await db.prepare(`
    SELECT u.id, u.role_id, u.permissions, r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.is_active = 1 AND u.deleted_at IS NULL
  `).all<AdminRow>()
  let after: AdminRow[]
  let affected: (row: AdminRow) => boolean
  const guards: Array<{ sql: string; params: Record<string, unknown> }> = []
  if ('user' in change) {
    const next = change.user
    affected = (row) => Number(row.id) === Number(next.id)
    after = rows.filter((row) => !affected(row))
    const role = next.roleId == null ? null : await db.prepare('SELECT code, permissions FROM roles WHERE id = @id')
      .get<{ code: string | null; permissions: string | null }>({ id: next.roleId })
    // A person in a role that is not there yet would get whatever the next new role is given. Who is in a lost role already can still be saved or switched off.
    if (role === undefined && Number(next.roleId) !== Number(next.roleWas)) return { refusal: roleMissingBody() }
    if (role) guards.push({ sql: ROLE_AS_READ_SQL, params: { id: next.roleId, code: role.code ?? null, permissions: role.permissions ?? null } })
    if (next.active) {
      after.push({ id: Number(next.id), role_id: next.roleId, permissions: next.permissions, role_code: role?.code ?? null, role_permissions: role?.permissions ?? null })
    }
  } else {
    const next = change.role
    affected = (row) => row.role_id != null && Number(row.role_id) === Number(next.id)
    after = rows.map((row) => (affected(row) ? { ...row, role_permissions: next.permissions } : row))
    if (isAdminControlUser({ role_permissions: next.permissions })) {
      const holders = rows.filter(affected).map((row) => ({ id: Number(row.id), permissions: row.permissions ?? null }))
      guards.push({ sql: HOLDERS_AS_READ_SQL, params: { id: next.id, holders: JSON.stringify(holders) } })
    }
  }
  // The same rule as every admin gate (isAdminControlUser), never the name.
  const admins = after.filter((row) => isAdminControlUser(row))
  if (!admins.length) return { refusal: lastAdminRequiredBody() }
  // Prefer an administrator this write does not touch.
  const witness = admins.find((row) => !affected(row)) ?? admins[0]
  const adminsNow = new Set(rows.filter((row) => isAdminControlUser(row)).map((row) => Number(row.id)))
  const adminsAfter = new Set(admins.map((row) => Number(row.id)))
  return {
    newAdmin: admins.some((row) => !adminsNow.has(Number(row.id))),
    noLongerAdmin: [...adminsNow].filter((id) => !adminsAfter.has(id)),
    guards: [{
      sql: WITNESS_SQL,
      params: {
        id: witness.id,
        role_id: witness.role_id ?? null,
        permissions: witness.permissions ?? null,
        role_code: witness.role_code ?? null,
        role_permissions: witness.role_permissions ?? null,
      },
    }, ...guards],
  }
}
