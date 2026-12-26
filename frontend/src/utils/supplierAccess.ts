import { effectivePermissions, isAdminControlUser, type PermissionUser } from './permissions.ts'

/** "View supplier": a product's supplier is shown to administrators and to an explicit grant. Mirrors cloudflare/src/lib/supplierAccess.ts. */
export function canViewSupplier(user: PermissionUser): boolean {
  return isAdminControlUser(user) || effectivePermissions(user).merged.product_supplier_view === true
}
