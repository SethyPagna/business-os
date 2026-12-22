#!/usr/bin/env node
// Every GET shape again after ANALYZE, last third. See test-read-budget-analyze-a-native.cjs.
'use strict'

const { runGetPass } = require('./read-budget/runner.cjs')

runGetPass({ analyze: true, partIndex: 2, label: 'test-read-budget-analyze-c' }).catch((e) => { console.error(`test-read-budget-analyze-c-native: crashed: ${e && e.stack}`); process.exitCode = 1 })
