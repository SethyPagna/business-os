'use strict'
// Second half of test-merge-by-date-oracle-native.cjs (same body): seeds 76 to 150. The whole took over 12 minutes on a busy runner.
process.env.ORACLE_RANGE = '76 150'
require('./test-merge-by-date-oracle-native.cjs')
