const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
function loadDependency(name, dependencies = {}) {
  const file = path.join(__dirname, '..', '..', 'src', 'lib', name + '.ts')
  const source = fs.readFileSync(file, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file,
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, id => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id]
    throw new Error(`Unmapped ${name} dependency: ${id}`)
  })
  return mod.exports
}
const { withFixStockHoldStub } = require('./fix_stock_hold_stub.cjs')
const productStockGuard = loadDependency('productStockGuard')
const stockTransaction = loadDependency('stockTransaction')
module.exports = productStockGuard

// Fixtures here hold no removed product, so a move of goods is the stock transaction alone; test-removed-product-comes-back-pure.cjs runs the real module.
const removedProducts = {
  executeGoodsMove: async (db, statements, move) => ({ results: await stockTransaction.executeStockTransaction(db, statements, move.policy), notes: {} }),
  strandedDateRefusal: async () => null,
  goodsOrigins: () => ({ back: [], away: [] }),
  movementsIn: () => [],
  productListVersions: () => [],
}

function withProductStockGuard(nextRequire) {
  return request => {
    const name = request.replace(/^\.(\.\/lib)?\//, '')
    if (name === 'productStockGuard') return productStockGuard
    if (name === 'stockTransaction') return stockTransaction
    if (name === 'removedProducts') return removedProducts
    // No request of these fixtures names refund methods; test-refund-parts-pure.cjs runs the real module.
    if (name === 'refundParts') return { REFUND_COLUMNS: [], requestedRefund: () => null, storedRefund: () => null, refundColumnList: () => '', refundValueList: () => '', refundHeldSql: () => '1', RefundPartsError: class extends Error {} }
    if (name === 'supplierReturnDates') return loadDependency(name, { './moneyPrecision': loadDependency('moneyPrecision'), './productBatches': nextRequire('../lib/productBatches') })
    return withFixStockHoldStub(nextRequire)(request)
  }
}
module.exports.withProductStockGuard = withProductStockGuard
module.exports.removedProducts = removedProducts
