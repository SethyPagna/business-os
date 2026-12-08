#!/usr/bin/env node
// Every GET shape again after ANALYZE, second third. See test-read-budget-analyze-a-native.cjs.
'use strict'

const { runGetPass } = require('./read-budget/runner.cjs')

runGetPass({ analyze: true, partIndex: 1, label: 'test-read-budget-analyze-b' }).catch((e) => { console.error(`test-read-budget-analyze-b-native: crashed: ${e && e.stack}`); process.exitCode = 1 })
