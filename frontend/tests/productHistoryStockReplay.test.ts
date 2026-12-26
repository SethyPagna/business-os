import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The Products page's History entries restore product fields only. Set out of stock and Change branch are undone by the
// server's own entry: the page records no Undo of stock.

const products = readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
const restore = products.slice(products.indexOf('const restoreProductSnapshots = useCallback'), products.indexOf('const refuseStockUndo = useCallback'))
assert.ok(restore.length > 0 && !/restoreProductBranchStock|adjustStock\(|transferStock\(/.test(restore), 'edit / bulk / price Undo restores fields only')
assert.match(products, /productApi\.clearStock\(\{ client_request_id: id/)
assert.doesNotMatch(products, /replayRecordedRemovals|clearProductStockByIds/)
assert.match(products, /productApi\.transferStockBulk\(\{ \.\.\.body, client_request_id: id \}\)/)
assert.doesNotMatch(products, /replayRecordedTransfers/)
assert.doesNotMatch(products, /restoreProductSnapshots\([^)]*'Undo (out-of-stock action|branch move)'/, 'no stock action undoes through a snapshot')

console.log('productHistoryStockReplay.test: OK')
