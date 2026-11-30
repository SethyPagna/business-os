'use strict'
// The programme record in budgets.json ({ rows_ceiling, by, moved? }): a re-measure (`measure.cjs --init`) carries the one already on file,
// so a moved date and its "moved" record are not reset to the first date. A first run, or an unreadable record, gets the original one.
const FIRST_PROGRAMME = { rows_ceiling: 100000, by: '2026-11-30' }

function carryProgramme(existingBudgets) {
  const old = existingBudgets && existingBudgets.programme
  const usable = old && typeof old === 'object' && Number.isFinite(old.rows_ceiling) && /^\d{4}-\d{2}-\d{2}$/.test(String(old.by))
  return usable ? old : { ...FIRST_PROGRAMME }
}

module.exports = { carryProgramme, FIRST_PROGRAMME }
