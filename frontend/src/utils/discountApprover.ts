import { holdsCostViewGrant } from './acquisitionCostAccess.ts'
import { discountLimitPercent } from './discountLimit.ts'
import { effectivePermissions, isAdminControlUser, type PermissionUser } from './permissions.ts'

/** Whether discount requests are for this account: the same people as canApproveDiscount in cloudflare/src/lib/discountApproval.ts, and nobody in a shop without a limit. */
export function answersDiscounts(user: PermissionUser, limit: unknown): boolean {
  if (discountLimitPercent(limit) === 0) return false
  if (isAdminControlUser(user)) return true
  const { merged } = effectivePermissions(user)
  return merged.review === true && merged.pos === true && holdsCostViewGrant(user)
}
