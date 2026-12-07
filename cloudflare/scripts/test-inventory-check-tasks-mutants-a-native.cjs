'use strict'
// Count tasks: the planted mutants of test-inventory-check-tasks-native.cjs, first half (every other one); each must be caught by the scenario that targets it.
// Files of their own so that the scenarios and each half of the mutants fit the release gate's 10 minutes per file.
// Run: node scripts/test-inventory-check-tasks-mutants-a-native.cjs
process.argv.push('--mutant-half=0')
require('./test-inventory-check-tasks-native.cjs')
