'use strict'
// Made-up rows added to the read-budget seed so that a measured copy is near the shop's real size (about 460,000 rows and
// 329 MB, 27 Dec 2026): sales with their lines and movements, and history rows with long texts. The texts are Khmer, as
// the shop's are: three bytes a letter, so a page fills with a third of the letters.

const PART = 20000

/** `rows` rows numbered j from 1, in statements small enough for D1. */
const numbered = (rows, insert, select) => Array.from({ length: Math.ceil(rows / PART) }, (_, part) =>
  `WITH RECURSIVE n(j) AS (SELECT ${part * PART + 1} UNION ALL SELECT j + 1 FROM n WHERE j < ${Math.min(rows, (part + 1) * PART)}) ${insert} SELECT ${select} FROM n`)

const day = "datetime('2026-01-01 03:00:00', '+' || (j % 360) || ' days')"
const text = (letters) => `replace(printf('%.${letters}c', 'h'), 'h', 'ក')`

function sizeSeed({ sales = 8000, lines = 25000, movements = 25000, history = 40000, historyText = 540 } = {}) {
  return [
    ...numbered(sales, 'INSERT INTO sales(id, receipt_number, branch_id, sale_status, total_usd, total_khr, amount_paid_usd, amount_paid_khr, payment_method, notes, items, created_at)',
      `2000000 + j, 'SIZE-' || j, 1, 'completed', (j % 50) + 0.25, ((j % 50) + 0.25) * 4000, (j % 50) + 0.25, ((j % 50) + 0.25) * 4000, 'cash', ${text(80)}, ${text(400)}, ${day}`),
    ...numbered(lines, 'INSERT INTO sale_items(id, sale_id, product_id, product_name, quantity, applied_price_usd, total_usd, total_khr, branch_id, pricing_snapshot_json)',
      `3000000 + j, 2000001 + j % ${sales}, 1000 + j % 8652, 'Made-up product ' || (j % 8652), 1 + j % 3, 2.5, 2.5, 10000, 1, '{"made_up":"' || ${text(200)} || '"}'`),
    ...numbered(movements, 'INSERT INTO inventory_movements(id, product_id, product_name, branch_id, movement_type, quantity, reason, user_name, created_at)',
      `4000000 + j, 1000 + j % 8652, 'Made-up product ' || (j % 8652), 1, CASE j % 3 WHEN 0 THEN 'sale' WHEN 1 THEN 'stock_in' ELSE 'adjustment' END, 1 + j % 5, ${text(60)}, 'Made-up user', ${day}`),
    ...numbered(history, 'INSERT INTO audit_logs(id, user_name, action, entity, entity_id, details, old_value, new_value, created_at)',
      `5000000 + j, 'Made-up user', 'update', 'product', CAST(1000 + j % 8652 AS TEXT), ${text(historyText)}, ${text(historyText)}, ${text(historyText)}, ${day}`),
  ]
}

module.exports = { sizeSeed }
