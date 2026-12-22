'use strict'
// Count tasks: the planted mutants of test-inventory-check-tasks-native.cjs, second half. See test-inventory-check-tasks-mutants-a-native.cjs.
// Run: node scripts/test-inventory-check-tasks-mutants-b-native.cjs
process.argv.push('--mutant-half=1')
require('./test-inventory-check-tasks-native.cjs')
