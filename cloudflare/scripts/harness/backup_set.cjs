'use strict'
/** A backup document made by hand, with the counts every real one has carried since the first (a restore refuses a set whose counts do not add up). */
const withCounts = (set) => ({
  ...set,
  summary: { ...set.summary, tableCount: Object.keys(set.tables).length, rowCount: Object.values(set.tables).reduce((sum, table) => sum + table.rows.length, 0) },
})

module.exports = { withCounts }
