'use strict'
// A small made-up shop for the speed measurement: enough products, lots and stock for the requests measured, a little sales
// history for the dashboard and the reports, one administrator, and clerks whose devices are already known. The same
// statements reach Turso through the copy tool.

const PRODUCTS = 120
const FIRST_PRODUCT = 1000
const STOCK = 500
const HISTORY = 60
const CUSTOMERS = 40
const ADMIN_ID = 901
const CLERK_IDS = [902, 903, 904, 905]
/** The read switches of the live shop. */
const SWITCHES = { ic_simple: 'on', ic_wired: 'on', ic_lot_counts: 'on', report_atomic: 'on', report_atomic_long: 'on', catalog_ranked_scope: 'on', products_typed_order_js: 'on', ledger_filter_sets: 'on', web_list: 'on', list_walk: 'on', governor: 'shadow:0.1' }
const KHMER = ['ក្រែម', 'ម្សៅ', 'សាប៊ូ', 'ទឹកអប់']

const KINDS = ['Cream', 'Powder', 'Soap', 'Perfume']
const product = (index) => {
  const id = FIRST_PRODUCT + index
  const kind = index % 4
  const name = `Product ${id} ${index % 3 === 0 ? KHMER[kind] : KINDS[kind]}`
  return { id, name, batch: 500000 + index, barcode: `885${String(id).padStart(10, '0')}`, price: 5 + (index % 10), khmer: index % 3 === 0 ? KHMER[kind] : null }
}
const products = () => Array.from({ length: PRODUCTS }, (_, index) => product(index))
const deviceOf = (userId) => `speed-device-${userId}`

const text = (value) => `'${String(value).replace(/'/g, "''")}'`
const rows = (insert, list) => Array.from({ length: Math.ceil(list.length / 40) }, (_, part) => `${insert} VALUES ${list.slice(part * 40, part * 40 + 40).join(', ')}`)

/** Every permission the measured requests ask for, short of "all": such a clerk needs a known device. */
const clerkPermissions = (keys) => JSON.stringify(Object.fromEntries(keys.map((key) => [key, true])))

/** `passwordHash` is a bcrypt hash of this run's password; `permissionKeys` the catalog of lib/permissions.ts. */
function shopSql({ passwordHash, permissionKeys, today = new Date() }) {
  const day = (back) => new Date(today.getTime() - back * 86400e3).toISOString().slice(0, 10)
  const at = (back) => `${day(back)} 04:00:00`
  const all = products()
  const sales = Array.from({ length: HISTORY }, (_, k) => ({ id: 100000 + k, back: 1 + k * 6, item: all[k % PRODUCTS], quantity: 1 + (k % 3) }))
  return [
    "INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')",
    "INSERT OR IGNORE INTO branches(id, name, is_active, is_default) VALUES (1, 'Main Shop', 1, 1)",
    "UPDATE branches SET name = 'Main Shop', role = 'shop', canonical_key = 'shop', is_active = 1, is_default = 1 WHERE id = 1",
    `INSERT INTO roles(id, name, code, permissions, is_system) VALUES (901, 'Speed admin', 'admin', '{"all":true}', 0), (902, 'Speed clerk', 'speed_clerk', ${text(clerkPermissions(permissionKeys))}, 0)`,
    ...rows('INSERT INTO users(id, username, name, password, role_id, permissions, is_active, organization_id, must_change_password)',
      [ADMIN_ID, ...CLERK_IDS].map((id) => `(${id}, 'speed_${id}', 'Speed ${id}', ${text(passwordHash)}, ${id === ADMIN_ID ? 901 : 902}, '{}', 1, (SELECT id FROM organizations ORDER BY id LIMIT 1), 0)`)),
    ...rows('INSERT INTO trusted_devices(user_id, device_id, device_name, status)', CLERK_IDS.map((id) => `(${id}, '${deviceOf(id)}', 'Speed till ${id}', 'approved')`)),
    // One shared shift a branch, as production runs: every till sells under it.
    "INSERT OR REPLACE INTO settings(key, value) VALUES ('shift_scope_mode', 'shop_wide')",
    ...rows('INSERT INTO suppliers(id, name)', ["(1, 'Speed supplier')"]),
    ...rows('INSERT INTO customers(id, name, phone, phone_normalized)', Array.from({ length: CUSTOMERS }, (_, i) => `(${i + 1}, 'Customer ${i + 1}', '000${String(i + 1).padStart(7, '0')}', '000${String(i + 1).padStart(7, '0')}')`)),
    ...rows('INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, stock_quantity, selling_price_usd, selling_price_khr, cost_price_usd, cost_price_khr, purchase_price_usd, is_active, brand, brand_compact, category, supplier, low_stock_threshold)',
      all.map((p) => `(${p.id}, ${text(p.name)}, ${text(p.name.toLowerCase())}, ${text(p.name.toLowerCase())}, '${p.barcode}', 'SKU-${p.id}', ${STOCK}, ${p.price}, ${p.price * 4000}, 2, 8000, 2, 1, 'Brand ${p.id % 8}', 'brand${p.id % 8}', 'Category ${p.id % 5}', 'Speed supplier', 3)`)),
    ...rows('INSERT INTO product_batches(id, variant_product_id, batch_key, lot_code, received_at, is_active, batch_number, unit_cost_usd, supplier_id, supplier_name, received_quantity, received_branch_id, received_cost_usd, received_branch_name)',
      all.map((p) => `(${p.batch}, ${p.id}, 'b-${p.id}', 'L-${p.id}', '${day(30)}', 1, 1, 2, 1, 'Speed supplier', ${STOCK}, 1, ${STOCK * 2}, 'Main Shop')`)),
    ...rows('INSERT INTO branch_batch_stock(batch_id, branch_id, quantity)', all.map((p) => `(${p.batch}, 1, ${STOCK})`)),
    ...rows('INSERT INTO branch_stock(product_id, branch_id, quantity)', all.map((p) => `(${p.id}, 1, ${STOCK})`)),
    ...rows("INSERT INTO sales(id, receipt_number, cashier_id, cashier_name, branch_id, branch_name, payment_method, exchange_rate, sale_status, subtotal_usd, total_usd, total_khr, amount_paid_usd, created_at, updated_at)",
      sales.map((s) => `(${s.id}, 'H-${s.id}', ${ADMIN_ID}, 'Speed ${ADMIN_ID}', 1, 'Main Shop', 'Cash', 4000, 'completed', ${s.item.price * s.quantity}, ${s.item.price * s.quantity}, ${s.item.price * s.quantity * 4000}, ${s.item.price * s.quantity}, '${at(s.back)}', '${at(s.back)}')`)),
    ...rows('INSERT INTO sale_items(sale_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr, cost_price_usd, total_usd, total_khr, branch_id, batch_id)',
      sales.map((s) => `(${s.id}, ${s.item.id}, ${text(s.item.name)}, ${s.quantity}, ${s.item.price}, ${s.item.price * 4000}, 2, ${s.item.price * s.quantity}, ${s.item.price * s.quantity * 4000}, 1, ${s.item.batch})`)),
    ...rows("INSERT INTO sale_payment_events(event_id, sale_id, direction, origin, payment_method, payment_details, amount_paid_usd, exchange_rate, received_at, branch_id, cashier_id, cashier_name)",
      sales.map((s) => `('speed-${s.id}', ${s.id}, 'in', 'checkout', 'Cash', '[]', ${s.item.price * s.quantity}, 4000, '${at(s.back)}', 1, ${ADMIN_ID}, 'Speed ${ADMIN_ID}')`)),
    `INSERT OR REPLACE INTO system_flags(key, value) VALUES ('read_switches', ${text(JSON.stringify({ epoch: 1, switches: SWITCHES }))})`,
    "DELETE FROM system_flags WHERE key = 'core_invariants_build'",
    "DELETE FROM system_flags WHERE key = 'stock_transaction_permit'",
  ]
}

/** What a clerk of a till may do; never "all", which would make the account an administrator's. */
const CLERK_KEYS = ['pos', 'sales', 'products', 'inventory', 'customers', 'shifts']

/** The statements with this run's password, which is made anew for each run. */
function shopStatements(password) {
  if (!password || password.length < 16) throw new Error('a password of 16 characters or more is needed')
  return shopSql({ passwordHash: require('bcryptjs').hashSync(password, 10), permissionKeys: CLERK_KEYS })
}

module.exports = { SWITCHES, shopSql, shopStatements, products, deviceOf, CLERK_KEYS, ADMIN_ID, CLERK_IDS, STOCK, PRODUCTS, KHMER }
