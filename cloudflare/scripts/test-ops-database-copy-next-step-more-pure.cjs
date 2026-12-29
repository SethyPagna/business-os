'use strict'
// The other half of test-ops-database-copy-next-step-pure.cjs: the states beyond the P1 findings.
// Run: node scripts/test-ops-database-copy-next-step-more-pure.cjs
process.env.NEXT_STEP_PART = 'more'
require('./test-ops-database-copy-next-step-pure.cjs')
