import type { PermissionValue } from '../../utils/permissions.ts'

// Confirmed gap (progress.md "Permissions redesign"): no built-in
// employee/manager/admin role presets are seeded anywhere in this app.
// These are starting points, not fixed roles -- Users.tsx offers them as
// one-click fills for a NEW role's permission set (see the preset buttons
// next to the role-name field), and the admin can still edit every key
// via PermissionEditor before saving, same as if they'd built it by hand.
// Picking a preset never creates or locks in a role named "Employee" --
// it just prefills roleForm.permissions; the role's actual name is
// whatever the admin typed.
//
// Only uses permission keys that already exist in permissionDefinitions.ts
// and, for a 'review' value, only on a key in REVIEW_TIER_KEYS (products,
// inventory, branches, returns, fees, contacts) -- picking Review Required
// for a key that isn't actually wired end to end would silently do
// nothing, the exact looks-wired-but-isn't gap this file's sibling already
// warns about. 'library' is deliberately absent from every preset's
// permissions below (merge session): the library view/manage split made
// browsing free for any authenticated user regardless of this key, and
// removed the Review Required tier entirely, so a leftover
// `library: 'review'` here would silently resolve to None (a real
// regression this session fixed -- see utils/permissions.ts's
// REVIEW_TIER_KEYS comment) rather than grant anything. Employee gets no
// library management (None, same as omitting the key); Manager still gets
// `library: true` (Full) below.
export type RolePresetKey = 'employee' | 'manager' | 'product_viewer' | 'admin'

export interface RolePreset {
  key: RolePresetKey
  labelKey: string
  label: string
  descriptionKey: string
  description: string
  permissions: Record<string, PermissionValue>
}

export const ROLE_PRESETS: RolePreset[] = [
  {
    key: 'employee',
    labelKey: 'role_preset_employee',
    label: 'Employee',
    descriptionKey: 'role_preset_employee_desc',
    description: 'Day-to-day front-line access: POS, individual Sales and Returns actions, and Contacts. Products: view, edit product information and upload images, with cost, prices and supplier locked. Dashboard view only, without export. No stock changes, bulk changes, imports, exports, contact financial history, supplier records, or administrative areas.',
    permissions: {
      // Keep this map EQUAL to cloudflare/src/lib/roleDefaults.ts employee (tests/rolePresetDefaults.test.ts pins it):
      // Dashboard view without export (owner, 15 Nov 2026; it was off by default since 20 Oct) and no inventory key (an Employee never writes physical stock).
      // No customer_portal: the live Employee row (MERGEPERM-REPORT section 5) has no Website Editor grant, and the
      // storefront announcement strip and posts are public content (release review P2-1). An admin can add one per user.
      dashboard: true,
      dashboard_export: false,
      pos: true,
      shift_close_forgotten: false,
      sales: true,
      'sales:status': true,
      'sales:customer': true,
      'sales:add_items': true,
      'sales:amend': true,
      'sales:bulk': false,
      'sales:import': false,
      'sales:export': false,
      // Owner, 16 Nov 2026: the courier's actual cost is visible to staff and administrator, as a visible granted permission (written here, not left to the code default).
      'sales:view_courier_cost': true,
      // Owner, 5 Oct 2026: product information edits and image upload, no costs. Full
      // tier with every other Products action off (keep in step with
      // cloudflare/src/lib/roleDefaults.ts DEFAULT_ROLE_PERMISSIONS.employee).
      products: true,
      'products:add': false,
      'products:delete': false,
      'products:bulk_delete': false,
      'products:variant': false,
      'products:import': false,
      'products:import_replace_all': false,
      'products:export': false,
      'products:merge_duplicates': false,
      'products:zero_qty_cleanup': false,
      'products:manage_lookups': false,
      'products:price': false,
      'products:supplier': false,
      'products:history': false,
      product_supplier_view: false,
      product_cost_view: false,
      product_cost_edit: false,
      inventory_checks: true,
      inventory_check_show_price: true,
      inventory_check_show_barcode: true,
      inventory_check_show_category: true,
      inventory_check_show_brand: true,
      inventory_check_show_stock: true,
      inventory_check_show_received: true,
      inventory_check_show_sales: true,
      inventory_check_show_customers: true,
      inventory_check_show_cost: false,
      receipt_settings: true,
      returns: true,
      'returns:bulk': false,
      'returns:export': false,
      contacts: true,
      'contacts:bulk': false,
      'contacts:financial_history': false,
      contacts_suppliers: false,
      contacts_full_phone: false,
    },
  },
  {
    key: 'manager',
    labelKey: 'role_preset_manager',
    label: 'Manager',
    descriptionKey: 'role_preset_manager_desc',
    description: "Full day-to-day operational access -- Dashboard, Website Editor, POS, Products, Inventory, Branches, Sales, Returns, Expenses, Contacts, Library, Audit Log, and the Review/Approval queue -- but not Users and roles, Backup restore/reset, or Security settings, which stay Admin-only.",
    // The ONE Manager seed (cloudflare/src/lib/roleDefaults.ts DEFAULT_ROLE_PERMISSIONS.manager is byte-equal; a parity
    // test pins it). Settings Full is main access only, so every extra a Manager needs is listed. drive_credentials
    // and ai_providers are deliberately left off: Drive control and AI provider keys are separate, critical grants.
    permissions: {
      dashboard: true,
      dashboard_export: true,
      customer_portal: true,
      portal_posts: true,
      portal_faq: true,
      portal_about: true,
      pos: true,
      shift_close_forgotten: true,
      products: true,
      product_supplier_view: true,
      product_cost_view: false,
      product_cost_edit: false,
      inventory: true,
      inventory_checks: true,
      inventory_check_show_price: true,
      inventory_check_show_barcode: true,
      inventory_check_show_category: true,
      inventory_check_show_brand: true,
      inventory_check_show_stock: true,
      inventory_check_show_received: true,
      inventory_check_show_sales: true,
      inventory_check_show_customers: true,
      inventory_check_show_cost: false,
      branches: true,
      sales: true,
      // Owner, 16 Nov 2026: the courier's actual cost is visible to staff and administrator, as a visible granted permission (written here, not left to the code default).
      'sales:view_courier_cost': true,
      returns: true,
      fees: true,
      contacts: true,
      // Managers keep the Suppliers tab (Part 383 R2 hid it behind this
      // extra grant); the Employee preset deliberately does not get it.
      contacts_suppliers: true,
      contacts_full_phone: false,
      library: true,
      audit_log: true,
      review: true,
      backup: true,
      settings: true,
      business_identity: true,
      sales_policy: true,
      receipt_settings: true,
    },
  },
  {
    // K6 (Part 387): the "view everything, touch nothing" arrangement the
    // user specced -- the image-only surface with EVERY view row
    // preselected (selling, VIP, barcode, category, brand, stock,
    // per-branch stock, batches-without-costs) and image actions as the
    // only writes. Each row stays individually toggleable after applying
    // the preset, and grants can be added on top (e.g. stock-in).
    key: 'product_viewer',
    labelKey: 'role_preset_product_viewer',
    label: 'Product Viewer',
    descriptionKey: 'role_preset_product_viewer_desc',
    description: 'View everything about products, touch nothing: search, browse, and manage images only, with every product fact visible -- selling and wholesale prices, barcode, category, brand, stock, per-branch stock, and received dates (costs stay hidden). No edit, no POS, no other pages.',
    permissions: {
      products_image_only: true,
      products_image_only_show_price: true,
      // No products_image_only_show_vip grant: the 2026-09-04 ruling deleted
      // that tier and its permission key. Wholesale carries the same numbers.
      products_image_only_show_wholesale: true,
      products_image_only_show_barcode: true,
      products_image_only_show_category: true,
      products_image_only_show_brand: true,
      products_image_only_show_stock: true,
      products_image_only_show_branch_stock: true,
      products_image_only_show_batches: true,
    },
  },
  {
    key: 'admin',
    labelKey: 'role_preset_admin',
    label: 'Administrator',
    descriptionKey: 'role_preset_admin_desc',
    description: 'Full access to every page and action, with nothing gated -- same as the existing "Administrator (full access)" override.',
    permissions: { all: true },
  },
]
