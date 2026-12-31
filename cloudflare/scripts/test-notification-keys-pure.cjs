'use strict'
// GET /api/notifications/summary: every section and every English-only fallback carries a key plus values,
// so the page can say it in Khmer, and the English text stays for a page that has not reloaded.
// Reuses the real-route harness of the summary trim test.
//
// Run: node scripts/test-notification-keys-pure.cjs
const assert = require('node:assert/strict')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const { raw, summary, section, ADMIN } = require('./test-notifications-summary-trim-pure.cjs')

const EXPECTED = {
  security: ['notification_security_summary', { deviceCount: 1, countryCount: 3 }],
  inventory: ['notification_inventory_summary', { outCount: 1, lowCount: 1 }],
  expiry: ['notification_expiry_summary', { expiredCount: 1, expiringCount: 0, unreadableCount: 0, days: 30 }],
  supplier_credit: ['notification_supplier_credit_summary', { overdueCount: 1, dueCount: 0, days: 7 }],
  sales: ['notification_sales_summary', { awaitingPaymentCount: 1, awaitingDeliveryCount: 0 }],
  loyalty: ['notification_loyalty_summary', { count: 1, threshold: 100 }],
  imports: ['notification_imports_summary', { count: 1 }],
  portal: ['notification_portal_summary', { count: 1 }],
  system: ['notification_system_backup_summary', undefined],
}

async function main() {
  seedStockFixture(raw.db, () => raw.db.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('loyalty_points_enabled', 'true'), ('notifications_loyalty_threshold', '100')"))
  seedStockFixture(raw.db, () => raw.db.exec(`
    INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active) VALUES ('Out one', 0, 0, 10, 1), ('Low one', 3, 0, 10, 1);
    INSERT INTO products (name, stock_quantity, out_of_stock_threshold, low_stock_threshold, is_active, expiry_date) VALUES ('Old one', 50, 0, 10, 1, date('now', '-3 day'));
    INSERT INTO product_batches (variant_product_id, batch_key, lot_code, received_at, is_active, supplier_name, payment_status, credit_due_date, unit_cost_usd, received_cost_usd, received_quantity)
      SELECT id, 'k1', 'L1', '2026-09-01', 1, NULL, 'credit', date('now', '-3 day'), 5, 25, 5 FROM products WHERE name = 'Old one';
    INSERT INTO sales (receipt_number, total_usd, sale_status) VALUES ('', 12.5, 'awaiting_payment');
    INSERT INTO import_jobs (id, type, status, phase, warning_count, finished_at) VALUES ('imp-1', 'products', 'completed', 'done', 2, datetime('now'));
    INSERT INTO customers (id, name) VALUES (7001, '');
    INSERT INTO loyalty_point_adjustments (customer_id, points) VALUES (7001, 500);
    INSERT INTO customer_share_submissions (id, customer_id, status, customer_name, membership_number, platform) VALUES (7002, 7001, 'pending', '', '', '');
    INSERT INTO users (id, username, name, password) VALUES (7003, 'staff1', 'Staff', 'x');
    INSERT INTO trusted_devices (user_id, device_id, status, requested_at) VALUES (7003, 'dev-1', 'pending', datetime('now'));
    INSERT INTO audit_logs (user_id, action, details, created_at) VALUES (7003, 'device_login_new_country', '{}', datetime('now'));
    INSERT INTO audit_logs (user_id, user_name, action, details, created_at) VALUES (7003, 'staff1', 'device_login_new_country', '{"deviceName":"Till 1","previousCountry":"KH","newCountry":"US"}', datetime('now', '-1 minute'));
    INSERT INTO audit_logs (user_id, user_name, action, details, created_at) VALUES (7003, 'staff1', 'device_login_new_country', '{}', datetime('now', '-2 minutes'));
  `))

  const res = await summary(ADMIN)
  assert.equal(res.status, 200)
  for (const [id, [key, params]] of Object.entries(EXPECTED)) {
    const found = section(res, id)
    assert.ok(found, `the ${id} section is present`)
    assert.equal(found.summaryKey, key, `${id} summary key`)
    assert.deepEqual(found.summaryParams, params, `${id} summary values`)
    assert.ok(found.summary.length > 0, `${id} keeps its English text for an old page`)
    for (const item of found.items) {
      assert.ok(item.metaKey, `${id}/${item.kind} carries a meta key`)
      assert.ok(item.meta.length > 0 && item.label.length > 0, `${id}/${item.kind} keeps English`)
    }
  }
  console.log('PASS every section carries a summary key, its values and the English text')

  const itemOf = (id, kind) => section(res, id).items.find((item) => item.kind === kind)
  const fallbackLabels = [
    ['supplier_credit', 'supplier_credit_overdue', 'notification_label_supplier_lot'],
    ['sales', 'sales_awaiting_payment', 'notification_label_sale'],
    ['loyalty', 'loyalty_points_balance', 'notification_label_customer'],
    ['portal', 'portal_pending_review', 'notification_label_submission'],
    ['security', 'security_device_new_country', 'notification_label_device'],
  ]
  for (const [id, kind, labelKey] of fallbackLabels) {
    assert.equal(itemOf(id, kind).labelKey, labelKey, `${kind}: an English stand-in name carries a key`)
    assert.ok(itemOf(id, kind).labelParams, `${kind}: and its values`)
  }
  assert.equal(itemOf('security', 'security_device_pending').labelKey, undefined, 'a real name is not replaced')
  const abroad = section(res, 'security').items.filter((item) => item.kind === 'security_device_new_country').slice(1)
  assert.deepEqual(abroad.map((item) => [item.label, item.labelKey]), [['staff1 · Till 1', undefined], ['staff1', undefined]], 'a sign-in from another country says who it was, and on which device when that is known')
  console.log('PASS English stand-in names carry a label key')
}

main().catch((error) => { console.error(error); process.exit(1) })
