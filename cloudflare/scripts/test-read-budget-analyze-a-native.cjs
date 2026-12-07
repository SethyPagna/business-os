#!/usr/bin/env node
// Every GET shape again after ANALYZE on the seeded copy: planner statistics turned the Inventory Check name page into a ~220M-row read, so each
// shape has its own rows_max_analyze. A 20 s deadline per request reports a runaway shape as over budget instead of timing the file out.
// The shapes are split by the same hash of their id as the gets files, into three files, so that each stays well under the release tests' 10 minutes per file
// (one file took 9 to 10 minutes on a loaded runner). This is the first third.
'use strict'

const { runGetPass } = require('./read-budget/runner.cjs')

runGetPass({ analyze: true, partIndex: 0, label: 'test-read-budget-analyze-a' }).catch((e) => { console.error(`test-read-budget-analyze-a-native: crashed: ${e && e.stack}`); process.exitCode = 1 })
