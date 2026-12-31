'use strict'
// Since 24 Dec a count that differs needs a note, and since A274 a count below stock also needs a saved reason. Tests about other rules say the sentence the server used
// to record by itself and name the reason that is no loss (Correction), so what they pin is unchanged. That sentence alone is nobody's words, and a figure that is not lower has no
// reason beside it, so such a line says something of its own (31 Dec).
// The rules themselves are pinned by test-inventory-check-count-reason-native.cjs and test-count-operation-pure.cjs, which do not use this.
const REASON = 'Count differs from stock', SAID = 'Counted twice'
const total = (lots, key) => lots.reduce((sum, lot) => sum + (lot[key] ?? 0), 0)
// A typed total is judged by its own figures, as the Worker judges it; dates alone by their sums.
const lower = (line) => line.countedQuantity != null && line.seenQuantity != null
  ? line.countedQuantity < line.seenQuantity
  : !Array.isArray(line.lots) || line.lots.some((lot) => lot.seen === undefined) || total(line.lots, 'counted') < total(line.lots, 'seen')
module.exports = (body) => body && Array.isArray(body.lines)
  ? { ...body, lines: body.lines.map((line) => line && typeof line === 'object'
    ? { ...line, ...(line.note === undefined ? { note: lower(line) ? REASON : SAID } : {}), ...(line.stock_reason === undefined && lower(line) ? { stock_reason: 'Correction' } : {}) }
    : line) }
  : body
