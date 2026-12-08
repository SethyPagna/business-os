#!/usr/bin/env node
// Raw env.DB sites (listed in test-raw-d1-sites-pure.cjs) bypass the metered wrapper in lib/db.ts, so their rows never reached the request's count and
// the daily allowance governor missed them. lib/stockTransaction.ts countRawRows() reports a raw result's own D1 meta (rows only: no call and no
// statement is added to any budget, so no budget decision moves). What this pins: the helper's arithmetic, that every raw stock batch reports its
// rows, that it never throws and that a missing hook is a no-op, and that each listed raw site that returns a result calls it.
// Mutation hook: STOCK_TRANSACTION_SOURCE points the loader at another copy of lib/stockTransaction.ts.
// Run: node scripts/test-raw-d1-rows-counted-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const SRC = path.join(__dirname, '../src')
function load(rel, overrides = {}, sourcePath) {
  const output = ts.transpileModule(fs.readFileSync(sourcePath || path.join(SRC, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => (Object.hasOwn(overrides, name) ? overrides[name] : require(name)), mod, mod.exports)
  return mod.exports
}

const HOOK_KEY = Symbol.for('business-os.request-metrics.v1')
const metrics = load('lib/requestMetrics.ts')
const stock = load('lib/stockTransaction.ts', { './db': {} }, process.env.STOCK_TRANSACTION_SOURCE)

let passed = 0
async function check(name, fn) {
  try { await fn(); passed += 1 } catch (error) { console.error(`FAIL ${name}\n  ${error.stack || error.message}`); process.exitCode = 1 }
}

const batchDb = (metas) => ({
  prepare: (sql) => ({ bind: () => ({ sql }), sql }),
  async batch(statements) { return statements.map((_, index) => ({ results: [], meta: metas[index] || {} })) },
})

async function inScope(fn) {
  let seen = null
  const off = metrics.addSealListener((acc) => { seen = acc })
  try { await metrics.runBackground(undefined, 'raw-rows-test', fn) } finally { off() }
  return seen
}

async function main() {
  await check('a single raw result reports its rows read and written to the run, and adds no call or statement to the invocation call budget (the metrics of the run still gain the statements and rows it reports)', async () => {
    const acc = await inScope(async () => { stock.countRawRows({ results: [], meta: { rows_read: 500, rows_written: 3 } }) })
    assert.equal(acc.rowsRead, 500)
    assert.equal(acc.rowsWritten, 3)
    assert.equal(acc.invocation.attemptedCalls, 0)
    assert.equal(acc.invocation.attemptedStatements, 0)
    assert.equal(acc.attemptedStatements, 0)
  })

  await check('every result of a raw batch is reported, and a result with no meta adds nothing', async () => {
    const acc = await inScope(async () => { stock.countRawRows([{ meta: { rows_read: 10, rows_written: 1 } }, { meta: { rows_read: 20, rows_written: 2 } }, {}, null]) })
    assert.equal(acc.rowsRead, 30)
    assert.equal(acc.rowsWritten, 3)
  })

  await check('outside any request or run, with no hook, or with garbage, it is a no-op that never throws', async () => {
    stock.countRawRows({ meta: { rows_read: 9 } })
    stock.countRawRows(undefined)
    stock.countRawRows(null)
    stock.countRawRows('text')
    const saved = globalThis[HOOK_KEY]
    delete globalThis[HOOK_KEY]
    try { stock.countRawRows({ meta: { rows_read: 9 } }) } finally { globalThis[HOOK_KEY] = saved }
    globalThis[HOOK_KEY] = { d1Call() { throw new Error('observer broke') } }
    try { stock.countRawRows({ meta: { rows_read: 9 } }) } finally { globalThis[HOOK_KEY] = saved }
  })

  await check('a raw stock batch (executeRawStockTransaction) reports the rows of the business statements and of the permit and release, and still costs exactly one call', async () => {
    const db = batchDb([{ rows_read: 1, rows_written: 1 }, { rows_read: 40, rows_written: 2 }, { rows_read: 0, rows_written: 1 }])
    let answer = null
    const acc = await inScope(async () => { answer = await stock.executeRawStockTransaction(db, [db.prepare('UPDATE products SET x = 1').bind()]) })
    assert.equal(answer.length, 1, 'the permit and the release are cut off the answer, as before')
    assert.equal(acc.rowsRead, 41)
    assert.equal(acc.rowsWritten, 4)
    assert.equal(acc.invocation.attemptedCalls, 1)
  })

  await check('a raw restore batch reports its rows too', async () => {
    const db = batchDb([{ rows_read: 2, rows_written: 2 }, { rows_read: 3, rows_written: 5 }, { rows_read: 0, rows_written: 1 }])
    const snapshot = JSON.stringify({ mode: 'restore', phase: 'inserting', token: 't', backupKey: 'k', startedAt: '2026-12-01T00:00:00.000Z', startedBy: 'x', updatedAt: '2026-12-01T00:00:00.000Z' })
    const acc = await inScope(async () => { await stock.executeRawRestoreStockTransaction(db, [db.prepare('INSERT INTO t VALUES (1)').bind()], { token: 't', backupKey: 'k', snapshot }) })
    assert.equal(acc.rowsRead, 5)
    assert.equal(acc.rowsWritten, 8)
  })

  const text = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  const calls = (rel) => (text(rel).match(/\bcountRawRows\(/g) || []).length
  await check('every countRawRows(x) call reports a result the code just awaited: x is declared by a const x = await ... within the 14 lines above it', () => {
    for (const rel of ['lib/backup.ts', 'lib/maintenance.ts', 'routes/importJobs.ts', 'lib/productWrites.ts']) {
      const lines = text(rel).split('\n')
      lines.forEach((line, index) => {
        const match = /\bcountRawRows\(([^)]*)\)/.exec(line)
        if (!match || /^(?:export )?(?:async )?function|import /.test(line.trim())) return
        const names = match[1].replace(/[\[\]]/g, '').split(',').map((name) => name.trim()).filter(Boolean)
        for (const name of names) {
          const above = lines.slice(Math.max(0, index - 14), index + 1).join('\n')
          assert.match(above, new RegExp(`const ${name} = (?:await|\\(await)`), `${rel}:${index + 1} reports ${name}, which no await above declares`)
        }
      })
    }
  })

  await check('each listed raw site that returns a result reports it (backup 6, product writes 2 plus two runCounted uses, maintenance 1, import jobs 1)', () => {
    assert.ok(calls('lib/backup.ts') >= 6, `backup.ts reports ${calls('lib/backup.ts')} results`)
    assert.ok(calls('lib/productWrites.ts') >= 2, `productWrites.ts reports ${calls('lib/productWrites.ts')} results`)
    assert.equal((text('lib/productWrites.ts').match(/\brunCounted\(/g) || []).length, 3, 'both statement.run() sites go through runCounted (one definition, two uses)')
    assert.ok(calls('lib/maintenance.ts') >= 1)
    assert.ok(calls('routes/importJobs.ts') >= 1)
    assert.match(text('lib/backup.ts'), /countRawRows\(page\)\n\s+const rows = page\.results/, 'the backup page read, the largest raw reader, is reported before its rows are used')
  })

  console.log(`${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
