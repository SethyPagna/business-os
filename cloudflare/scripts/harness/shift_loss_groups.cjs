'use strict'
// Release 46: the shift figures also say how the removed stock splits (broken, lost, not sorted) and what returned broken goods cost, and the message prints those
// parts with revenue and profit after the losses. A base commit from before has none of it. These two take exactly that out of the NEW side, after checking it.
const assert = require('node:assert/strict')
const GROUPS = ['removal_loss_broken_usd', 'removal_loss_lost_usd', 'removal_loss_unsorted_usd']
const RETURNED = 'removal_loss_returned_usd'
const cents = (value) => Math.round(Number(value) * 100)

/** A copy of `value` without the loss groups; `seen.count` is how many blocks had them. */
function withoutLossGroups(value, seen = { count: 0 }) {
  if (Array.isArray(value)) return value.map((entry) => withoutLossGroups(entry, seen))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, entry] of Object.entries(value)) if (!GROUPS.includes(key) && key !== RETURNED) out[key] = withoutLossGroups(entry, seen)
  if (GROUPS.some((key) => key in value) || RETURNED in value) {
    for (const key of [...GROUPS, RETURNED]) assert.equal(typeof value[key], 'number', `${key} is a number beside the others`)
    assert.equal(GROUPS.reduce((sum, key) => sum + cents(value[key]), 0), cents(value.removal_loss_usd), 'broken, lost and not sorted add up to the loss')
    assert.ok(value[RETURNED] >= 0)
    seen.count += 1
  }
  return out
}

const ROWS = /^\W*(?:Broken|Lost|Loss, not sorted|Broken goods from returns[^/:]*|Revenue incl\. losses|Profit incl\. losses)\/[^:]*: /
/** The message without the rows of the parts and of revenue and profit after the losses. */
const withoutLossRows = (text) => String(text).split('\n').filter((row) => !ROWS.test(row)).join('\n')

module.exports = { withoutLossGroups, withoutLossRows }
