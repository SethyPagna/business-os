'use strict'
// Since 24 Dec a count that differs needs a reason. Tests about other rules say the sentence the server used to record by itself, so what they pin is unchanged.
// The rule itself is pinned by test-inventory-check-count-reason-native.cjs, which does not use this.
const REASON = 'Count differs from stock'
module.exports = (body) => body && Array.isArray(body.lines)
  ? { ...body, lines: body.lines.map((line) => line && typeof line === 'object' && line.note === undefined ? { ...line, note: REASON } : line) }
  : body
