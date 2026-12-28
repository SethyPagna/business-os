// A date-only window runs from 00:00 on its first day to the end of its last day in the shop's time (UTC+7).
// The two functions that decide how long a cached answer stays good must turn at exactly those instants,
// whatever time zone the running machine is in.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Database = require('better-sqlite3')
const { buildSync } = require('esbuild')

const src = path.join(__dirname, '..', 'src')
function bundle(file) {
  const built = buildSync({ entryPoints: [path.join(src, file)], bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent' })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, require)
  return mod.exports
}
function portalEdgeSeconds(explicitWindowBound) {
  const source = fs.readFileSync(path.join(src, 'routes', 'portal.ts'), 'utf8')
  const ast = ts.createSourceFile('portal.ts', source, ts.ScriptTarget.Latest, true)
  const declaration = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'secondsUntilNextWindowEdge')
  assert.ok(declaration, 'routes/portal.ts declares secondsUntilNextWindowEdge')
  const { outputText } = ts.transpileModule(declaration.getText(ast).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
  return new Function('explicitWindowBound', `${outputText}\nreturn secondsUntilNextWindowEdge`)(explicitWindowBound)
}

async function main() {
  const { nextPromotionEdge } = bundle('lib/rankedScope.ts')
  const secondsUntilNextWindowEdge = portalEdgeSeconds(bundle('lib/businessDateWindow.ts').explicitWindowBound)
  const sqlite = new Database(':memory:')
  sqlite.exec(`CREATE TABLE products (discount_enabled INTEGER, discount_starts_at TEXT, discount_ends_at TEXT);
    CREATE TABLE promotion_rules (is_active INTEGER, starts_at TEXT, ends_at TEXT)`)
  const db = { prepare: (sql) => ({ get: async (params) => sqlite.prepare(sql).get(params) }) }

  // The window is the single day 20 Dec 2026: it opens at 19 Dec 17:00 UTC and is over at 20 Dec 17:00 UTC.
  const opens = '2026-12-19 17:00:00', over = '2026-12-20 17:00:00'
  for (const zone of ['UTC', 'Asia/Phnom_Penh', 'America/New_York']) {
    process.env.TZ = zone
    for (const [table, start, end, flag] of [['products', 'discount_starts_at', 'discount_ends_at', 'discount_enabled'], ['promotion_rules', 'starts_at', 'ends_at', 'is_active']]) {
      sqlite.exec('DELETE FROM products; DELETE FROM promotion_rules')
      sqlite.prepare(`INSERT INTO ${table} (${flag}, ${start}, ${end}) VALUES (1, '2026-12-20', '2026-12-20')`).run()
      for (const [now, expected] of [
        ['2026-12-19T16:59:59Z', opens], // 23:59:59 the day before
        ['2026-12-19T17:00:00Z', over], // 00:00 on the first day
        ['2026-12-20T16:59:59Z', over], // 23:59:59 on the last day
        ['2026-12-20T17:00:00Z', over], // 00:00 the next day: an end with a time of day counts through its last second, so nothing is kept in the second of an end
        ['2026-12-20T17:00:01Z', null],
      ]) assert.equal(await nextPromotionEdge(db, new Date(now)), expected, `${zone} ${table} at ${now}`)
    }
    // The banner reading also keeps 20 Dec 00:00 UTC (07:00 shop time), where its text comparison turns.
    for (const [now, expected] of [
      ['2026-12-19T16:59:59Z', 1],
      ['2026-12-19T17:00:00Z', 7 * 3600],
      ['2026-12-20T16:59:59Z', 1],
      ['2026-12-20T17:00:00Z', null],
    ]) assert.equal(secondsUntilNextWindowEdge([{ starts_at: '2026-12-20', ends_at: '2026-12-20' }], Date.parse(now)), expected, `${zone} portal at ${now}`)
  }
  console.log('PASS date-only window edges: 00:00, 23:59:59 and the next 00:00 in shop time, in three machine time zones')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
