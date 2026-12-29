'use strict'
// The ONE reader rule of the stored sales day rows (lib/salesDailyRowStore.ts): a source lint over src/**, with positive controls, and the helper's own shape.
//   - a literal naming a sales_day_* table sits only inside a statement built through salesDayRowsReadable(), and never under src/routes/**;
//   - a file that calls salesDayRowsReadable() also calls salesDailyRowReadsOpen() (the global gate: quarantine, pending verify, maintenance);
//   - commitStatement( is called only by the row store;
//   - the helper takes no parameter for the epoch (it reads system_flags in the same statement), embeds the current kernel, and refuses a column that is not a plain identifier.
// Each rule is proved able to fail by planted violating sources (in memory: a scratch copy of nothing on disk). Run (from cloudflare/): node scripts/test-sales-daily-reader-rule-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const STORE = 'src/lib/salesDailyRowStore.ts'
// Lists of table names: the database copy moves whole tables as bytes, a factory reset empties them. Neither reads a stored day.
// Only a literal holding no SQL is let through there.
const COPY_CLASSES = 'src/lib/dbCopyCore.ts', RESET_LISTS = 'src/lib/coreDataInvariants.ts'
const SQL_WORD = /\b(?:SELECT|FROM|INSERT|UPDATE|DELETE|JOIN)\b/i
const TABLE = /\bsales_day_(?:money|group|product|remainder|row)\b/
const ANY_TABLE = /\bsales_day_/
const HELPER_CALL = /\bsalesDayRowsReadable(?:AnyDay)?\(/
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

function sourcesOf(directory) {
  const out = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) out.push(...sourcesOf(full))
    else if (entry.name.endsWith('.ts')) out.push({ path: `src/${path.relative(SRC, full).split(path.sep).join('/')}`, text: fs.readFileSync(full, 'utf8') })
  }
  return out
}

function lint(files) {
  const violations = []
  for (const file of files) {
    if (file.path === STORE) continue
    const sf = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true)
    const calls = new Set()
    const inRoutes = file.path.startsWith('src/routes/')
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const name = ts.isIdentifier(node.expression) ? node.expression.text : ''
        calls.add(name)
        if (name === 'commitStatement') violations.push(`${file.path}: commitStatement( outside the row store`)
      }
      const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
      if (literal && ANY_TABLE.test(node.text) && !([COPY_CLASSES, RESET_LISTS].includes(file.path) && !SQL_WORD.test(node.text))) {
        if (inRoutes) violations.push(`${file.path}: a route names a sales_day_ table`)
        else if (TABLE.test(node.text)) {
          let top = node
          while (top.parent && (ts.isTemplateExpression(top.parent) || ts.isTemplateSpan(top.parent) || ts.isParenthesizedExpression(top.parent) || (ts.isBinaryExpression(top.parent) && top.parent.operatorToken.kind === ts.SyntaxKind.PlusToken))) top = top.parent
          if (!HELPER_CALL.test(top.getText(sf))) violations.push(`${file.path}: a sales_day_ table outside a statement built through salesDayRowsReadable`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    if ((calls.has('salesDayRowsReadable') || calls.has('salesDayRowsReadableAnyDay')) && !calls.has('salesDailyRowReadsOpen')) violations.push(`${file.path}: calls salesDayRowsReadable without salesDailyRowReadsOpen`)
  }
  return violations
}

const real = sourcesOf(SRC)

check('the real source has no violation, and the lint saw the store and the routes (not vacuous)', () => {
  assert.ok(real.length > 100 && real.some((f) => f.path === STORE) && real.filter((f) => f.path.startsWith('src/routes/')).length > 20)
  assert.ok(real.find((f) => f.path === STORE).text.includes('export function salesDayRowsReadable') && real.find((f) => f.path === STORE).text.includes('export async function salesDailyRowReadsOpen'))
  assert.deepEqual(lint(real), [])
})

const good = { path: 'src/lib/plantedGood.ts', text: "import { salesDayRowsReadable, salesDailyRowReadsOpen } from './salesDailyRowStore'\nexport async function read(db: any) { if (!(await salesDailyRowReadsOpen(db))) return []\n  return db.prepare(`SELECT * FROM sales_day_money WHERE ${salesDayRowsReadable('business_date')}`).all() }\n" }
const planted = {
  'a table in a plain statement': [{ path: 'src/lib/plantedReader.ts', text: "export const q = 'SELECT * FROM sales_day_money WHERE business_date = @d'\n" }, /outside a statement built through/],
  'a table in a concatenated statement': [{ path: 'src/lib/plantedConcat.ts', text: "export const q = 'SELECT * FROM sales_day_group WHERE ' + (1 + 1)\n" }, /outside a statement built through/],
  'a route naming a table even through the helper': [{ path: 'src/routes/plantedRoute.ts', text: good.text }, /a route names a sales_day_ table/],
  'the helper without the global gate': [{ path: 'src/lib/plantedNoGate.ts', text: "import { salesDayRowsReadable } from './salesDailyRowStore'\nexport const q = () => `SELECT * FROM sales_day_row WHERE ${salesDayRowsReadable('business_date')}`\n" }, /without salesDailyRowReadsOpen/],
  'the all-history helper without the global gate': [{ path: 'src/lib/plantedAnyDayNoGate.ts', text: "import { salesDayRowsReadableAnyDay } from './salesDailyRowStore'\nexport const q = () => `SELECT * FROM sales_day_row WHERE ${salesDayRowsReadableAnyDay('business_date')}`\n" }, /without salesDailyRowReadsOpen/],
  'a statement over a table in the copy classes file': [{ path: COPY_CLASSES, text: "export const q = 'SELECT * FROM sales_day_money'\n" }, /outside a statement built through/],
  'a statement over a table in the file of the reset lists': [{ path: RESET_LISTS, text: "export const q = 'SELECT * FROM sales_day_money'\n" }, /outside a statement built through/],
  'a commit statement outside the store':[{ path: 'src/lib/plantedCommit.ts', text: "import { commitStatement } from './salesDailyTotals'\nexport const s = (c: any) => commitStatement(c, 1)\n" }, /commitStatement\( outside the row store/],
}

check('a source that follows the rule is clean (negative control)', () => assert.deepEqual(lint([...real, good]), []))

for (const [name, [file, expected]] of Object.entries(planted)) {
  check(`positive control: ${name} turns the lint red`, () => {
    const found = lint([...real, file])
    assert.ok(found.some((line) => expected.test(line) && line.startsWith(file.path)), `${name}: ${found.join(' | ') || 'nothing found'}`)
  })
}

const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: () => { throw new Error('no database') } }]]))
const S = loader.src('lib/salesDailyRowStore.ts')
const T = loader.src('lib/salesDailyTotals.ts')

check('the helper reads the epoch inside the statement (no parameter), embeds the current kernel, and every clause is there', () => {
  const sql = S.salesDayRowsReadable('t.business_date')
  const anyDay = S.salesDayRowsReadableAnyDay('t.business_date')
  assert.deepEqual(sql.match(/@\w+/g), ['@from', '@to'], 'the window form binds only the statement\'s own window, never the epoch')
  assert.equal(anyDay.includes('@'), false, 'the all-history form binds nothing')
  assert.ok(sql.startsWith('t.business_date IN (SELECT business_date FROM sales_daily_totals WHERE business_date BETWEEN @from AND @to AND '))
  assert.ok(anyDay.startsWith('t.business_date IN (SELECT business_date FROM sales_daily_totals WHERE state = 0'))
  const rule = (text) => text.slice(text.indexOf('state = 0'))
  assert.equal(rule(sql), rule(anyDay), 'both forms carry the same rule, once')
  for (const clause of ['state = 0', "(refusal IS NULL OR refusal = '')", `kernel_version = ${T.SALES_DAILY_KERNEL_VERSION}`, "data_epoch = (SELECT value FROM system_flags WHERE key = 'data_epoch')"]) assert.ok(sql.includes(clause) && anyDay.includes(clause), clause)
  for (const bad of ['business_date; DROP TABLE x', "a'b", 'a b', '', '1', 'a.b.c']) {
    assert.throws(() => S.salesDayRowsReadable(bad), /sales_day_readable_column/, bad)
    assert.throws(() => S.salesDayRowsReadableAnyDay(bad), /sales_day_readable_column/, bad)
  }
  assert.equal(typeof S.SALES_DAY_ROWS_READABLE_SQL, 'undefined', 'the old parameter-taking rule is gone')
})

console.log(`${passed} reader-rule checks passed`)
