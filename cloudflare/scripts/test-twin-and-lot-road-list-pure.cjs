'use strict'
// Two questions have one answer each, and every road that asks them is listed here:
//   (a) which received date incoming goods join -- resolveReceiptLotTarget (goods arriving) or movedLotJoins / matchDuplicateLots
//       (stock that already has a date: a move, a merge);
//   (b) which other product is the same item -- findSameIdentityProduct / findIdentityMatch(es), or twinSql inside SQL.
// A new or changed road turns this red: make it ask the function, then list it with what it is.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert')

const SRC = path.join(__dirname, '..', 'src')
const files = []
const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) e.isDirectory() ? walk(path.join(dir, e.name)) : /\.ts$/.test(e.name) && files.push(path.join(dir, e.name)) }
walk(SRC)
const code = new Map(files.map((file) => [path.relative(SRC, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*|import )/.test(line)).join('\n')]))

function counted(pattern) {
  const out = {}
  for (const [file, text] of [...code].sort()) {
    if (file.startsWith('routes/fees')) continue // fee names, not products
    const found = text.match(new RegExp(pattern, 'g'))
    if (found) out[file] = found.length
  }
  return out
}

const LISTS = {
  'writes a received date': [/INSERT (?:OR IGNORE )?INTO product_batches\b/.source, {
    'lib/importEngine.ts': 2,
    'lib/productBatches.ts': 4,
    'lib/productWrites.ts': 2,
    'lib/returnExchangeWrite.ts': 1,
    'lib/stockActionCommit.ts': 1,
    'lib/stockInLineEdit.ts': 1,
    'lib/transferOperation.ts': 1,
  }],
  'plans goods onto a received date': [/(?<!function )\bplanReceiveBatchStock\(/.source, {
    'lib/datedStockCountApply.ts': 1,
    'lib/importEngine.ts': 1,
    'lib/productBatches.ts': 1,
    'lib/returnExchangePlan.ts': 1,
    'lib/stockRevert.ts': 1,
    'lib/stockSession.ts': 1,
    'routes/inventory.ts': 3,
    'routes/returns.ts': 2,
  }],
  'asks which received date incoming goods join': [/(?<!function )\b(?:resolveReceiptLotTarget|prepareReceiptLotTarget|receiveBatchStock)\(/.source, {
    'lib/createFold.ts': 1,
    'lib/datedStockCountApply.ts': 1,
    'lib/importEngine.ts': 2,
    'lib/productBatches.ts': 2,
    'lib/stockActionCommit.ts': 1,
    'lib/stockInLineEdit.ts': 1,
    'lib/stockSession.ts': 1,
    'routes/batches.ts': 1,
    'routes/inventory.ts': 4,
  }],
  'asks which received date existing stock joins': [/(?<!function )\b(?:movedLotJoins|matchDuplicateLots)\(/.source, {
    'lib/productMergeCostPreview.ts': 1,
    'lib/productMergeLots.ts': 1,
    'lib/productMergeSnapshot.ts': 1,
    'lib/transferOperation.ts': 1,
    'routes/products.ts': 5,
  }],
  'asks which product is the same item': [/(?<!function )\b(?:findSameIdentityProduct|findIdentityMatch|findIdentityMatches|twinSql)\(/.source, {
    'lib/productBulkRemoval.ts': 1,
    'lib/removedProducts.ts': 2,
    'lib/reviewApply.ts': 2,
    'routes/branches.ts': 2,
    'routes/inventory.ts': 1,
    'routes/products.ts': 1,
  }],
  'looks products up by their name': [/\bname_key *(?:=|IN\b)|LOWER\(TRIM\(REPLACE\(REPLACE\(REPLACE\((?:p\.)?name\b/.source, {
    'lib/catalogCardStore.ts': 2,
    'lib/familyPagination.ts': 4,
    'lib/familyStockStats.ts': 2,
    'lib/inventoryCheckTasks.ts': 1,
    'lib/productIdentity.ts': 3,
    'lib/productListOrder.ts': 1,
    'lib/productWrites.ts': 4,
    'lib/removedProducts.ts': 1,
    'lib/renameCascade.ts': 3,
    'lib/stockSession.ts': 4,
    'routes/contacts.ts': 3,
    'routes/products.ts': 6, // one is the typed product export: the rest of each matched name family, as its pages show
  }],
}

if (process.argv.includes('--print')) {
  for (const [what, [pattern]] of Object.entries(LISTS)) console.log(what, JSON.stringify(counted(pattern)))
  process.exit(0)
}
for (const [what, [pattern, listed]] of Object.entries(LISTS)) assert.deepStrictEqual(counted(pattern), listed, `a road that ${what} appeared, moved or went: see the head of this file`)

// The same-item functions themselves ask for the "Keep both" mark.
const identity = code.get('lib/productIdentity.ts')
for (const name of ['findSameIdentityProduct', 'findIdentityMatch', 'findIdentityMatches']) {
  const at = identity.indexOf(`export async function ${name}(`)
  assert.ok(at >= 0 && /readKeptApart\(db\)/.test(identity.slice(at, identity.indexOf('\n}', at))), `${name} asks for the "Keep both" mark`)
}
console.log('PASS test-twin-and-lot-road-list-pure')
