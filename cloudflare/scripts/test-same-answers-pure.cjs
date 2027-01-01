'use strict'
// The tool that asks two versions the same questions (scripts/same-answers) notices what it is there for: a wrong figure, a missing row, a changed order, a refusal and an
// answer that was kept too long, each by its address and field; what the administrator is shown and a manager or cashier is not; and one version asked twice, with its clock a minute further, gives no difference at all. Synthetic data.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { askBoth, forget, here } = require('./same-answers/run.cjs')
const { differences, emptied } = require('./same-answers/compare.cjs')
const { livedShop } = require('./same-answers/shops.cjs')

const kinds = (before, after) => { const out = []; differences(before, after, (d) => out.push(`${d.kind} ${d.path}`)); return out }

function rules() {
  const row = (id, total) => ({ id, total })
  assert.deepEqual(kinds({ items: [row(1, 5), row(2, 6)] }, { items: [row(1, 5), row(2, 6)] }), [])
  assert.deepEqual(kinds({ items: [row(1, 5), row(2, 6)] }, { items: [row(2, 6), row(1, 5)] }), ['order items[]'])
  assert.deepEqual(kinds({ items: [row(1, 5), row(2, 6)] }, { items: [row(1, 5)] }), ['row missing items[]'])
  assert.deepEqual(kinds({ items: [row(1, 5)] }, { items: [row(1, 5), row(2, 6)] }), ['row too many items[]'])
  assert.deepEqual(kinds({ items: [row(1, 5), row(2, 6)] }, { items: [row(1, 5), row(2, 6.01)] }), ['value items[].total'])
  assert.deepEqual(kinds({ total: 5 }, { total: '5' }), ['type total'])
  assert.deepEqual(kinds({ total: 0 }, { total: null }), ['type total'])
  assert.deepEqual(kinds({ total: 5, page: 1 }, { total: 5 }), ['field missing page'])
  assert.deepEqual(kinds({ total: 5 }, { total: 5, page: 1 }), ['field added page'])
  // Rows without a name of their own: the same row twice is two rows.
  assert.deepEqual(kinds([['a', 1], ['a', 1], ['b', 2]], [['a', 1], ['b', 2]]), ['row missing []'])
  assert.deepEqual(kinds(['a,1', 'b,2'], ['b,2', 'a,1']), ['order []'])
  // A moment may differ; no moment, or a moment on one side only, may not.
  assert.deepEqual(kinds({ generatedAt: '2026-12-31T10:00:00Z' }, { generatedAt: '2026-12-31T10:01:00Z' }), ['moment generatedAt'])
  assert.deepEqual(kinds({ generatedAt: '2026-12-31T10:00:00Z' }, { generatedAt: null }), ['type generatedAt'])
  assert.deepEqual(kinds({ generatedAt: '2026-12-31T10:00:00Z' }, { generatedAt: '2026-12-31T10:11:00Z' }), ['value generatedAt'])
  assert.deepEqual(kinds({ created_at: '2026-12-31T10:00:00Z' }, { created_at: '2026-12-31T10:01:00Z' }), ['value created_at'])
  // A line that both versions wrote while they were asked carries its own second, also inside the mark of the next page; an older one must be the same.
  const [first, second] = [0, 1000].map((ms) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ')), page = (...parts) => Buffer.from(JSON.stringify(parts)).toString('base64url')
  assert.deepEqual(kinds({ created_at: first, nextCursor: page(first, 94) }, { created_at: second, nextCursor: page(second, 94) }), ['moment created_at', 'moment nextCursor'])
  assert.deepEqual(kinds({ nextCursor: page(first, 94) }, { nextCursor: page(second, 95) }), ['value nextCursor'])
  assert.deepEqual(kinds({ nextCursor: page('2026-12-31 10:00:00', 94) }, { nextCursor: page('2026-12-31 10:00:01', 94) }), ['value nextCursor'])
  // Two people and one version: a text one of them does not get is named, by its place; another text, a number or an empty one on both sides is not.
  const lost = (full, less) => { const list = []; emptied(full, less, (d) => list.push(`${d.kind} ${d.path}`)); return list }
  assert.deepEqual(lost({ rows: [[101, 'Rose Serum', '', '885'], [102, 'Oat Soap', 'Plain', '']] }, { rows: [[101, null, '', null], [102, null, null, '']] }), ['empty rows[][1]', 'empty rows[][3]', 'empty rows[][1]', 'empty rows[][2]'], 'rows that are known by the places of their values')
  assert.deepEqual(lost({ items: [{ id: 1, name: 'A', cost: 2 }, { id: 2, name: 'B' }] }, { items: [{ id: 2, name: '' }, { id: 1, name: 'A' }] }), ['empty items[].name'])
  assert.deepEqual(lost({ item: { brand: 'X', note: null }, tags: ['a', 'b'] }, { item: null, tags: ['b'] }), ['not there item.brand', 'row missing tags[]'])
  assert.deepEqual(lost({ items: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] }, { items: [{ id: 2, name: 'B' }] }), ['row missing items[]'])
  assert.deepEqual(lost({ old_value: '{"name":"A","cost":2}' }, { old_value: '{"name":null}' }), ['empty old_value{}.name'], 'also inside a text that holds a record')
  assert.deepEqual(lost({ phone: '012000111', n: 3, empty: '' }, { phone: '012***111', n: null }), [])
  console.log('PASS the comparison names a value, a type, a missing and an extra row, an order and a missing field')
}

const missed = (result) => result.rights.lines.map((line) => `${line.as}: ${line.kind} ${line.address} ${line.path}`)
const told = (result) => result.between.faults().map((line) => `${line.kind} ${line.address} ${line.path}`)

async function main() {
  rules()
  const folder = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'same-answers-test-'))
  try {
    const { database, questions, failure, routes } = await livedShop(here, path.join(folder, 'shop.sqlite'), { seed: 2, length: 40, mixes: 4 })
    assert.equal(failure, null, failure?.message)
    const asked = new Set(questions.map((q) => q.address))
    assert.deepEqual(routes.filter((route) => !asked.has(route)), [], 'every GET address of the Worker is asked')
    const same = { old: here, now: here, database, folder }
    // Every address with few questions each; the whole list is for scripts/same-answers/run.cjs.
    const seen = new Map(), few = questions.filter((q) => { const key = `${q.address} ${q.as} ${q.switches.length > 0}`, n = (seen.get(key) ?? 0) + 1; seen.set(key, n); return n <= 3 })
    const later = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10) === new Date(Date.now() + 7 * 3600e3 + 120e3).toISOString().slice(0, 10) ? 61e3 : -61e3
    const clean = await askBoth({ ...same, questions: few, spoil: (world) => { world.clockMs = later } })
    assert.deepEqual(told(clean), [], 'one version asked twice')
    assert.deepEqual(clean.forgetful.map((line) => `${line.address} ${line.path}`), [], 'and it answers its own question the same way again')
    assert.ok((clean.statuses.get(200) ?? 0) > few.length / 2, `most questions have an answer: ${[...clean.statuses].join(' | ')}`)

    const sales = few.filter((q) => q.address === '/api/sales' && q.as === 'admin')
    const found = async (what, wanted, more) => { const lines = told(await askBoth({ ...same, questions: sales, again: false, ...more })); assert.ok(lines.some((line) => wanted.test(line)), `${what}: ${lines.join('; ') || 'nothing'}`) }
    const last = 'id=(SELECT MAX(id) FROM sales)'
    // The shop's own guards would refuse such rows, so the spoiled copy loses them first.
    const spoiled = (sql) => (world) => { world.exec('PRAGMA foreign_keys=OFF'); for (const { name } of world.rows("SELECT name FROM sqlite_master WHERE type='trigger'")) world.exec(`DROP TRIGGER "${name}"`); world.exec(sql) }
    await found('a wrong figure', /^value \/api\/sales .*\btotal_usd$/, { spoil: spoiled(`UPDATE sales SET total_usd=total_usd+0.01 WHERE ${last}`) })
    await found('a missing row', /^row missing \/api\/sales /, { spoil: spoiled(`DELETE FROM sales WHERE ${last}`) })
    await found('a changed order', /^order \/api\/sales /, { spoil: spoiled(`UPDATE sales SET created_at=datetime(created_at,'-1 day') WHERE ${last}`) })
    // A name that the Worker takes for a cost: the manager and the cashier still get their list, without a name in it.
    const list = few.filter((q) => q.address === '/api/products/search'), staff = (more) => askBoth({ ...same, questions: list, again: false, ...more }), before = missed(await staff())
    const planted = missed(await staff({ edits: [[/function isAcquisitionCostKey\d*\(key\d*\) \{/, (line) => `${line} if (arguments[0] === "name") return true;`]] }))
    for (const who of ['manager', 'cashier']) assert.ok(!before.some((line) => line.startsWith(`${who}: `) && line.endsWith('items[].name')) && planted.includes(`${who}: not there /api/products/search items[].name`), `a name emptied for the ${who}: ${planted.slice(0, 8).join('; ') || 'nothing'}`)
    console.log(`PASS ${routes.length} addresses, ${few.length} of ${questions.length} questions: one version asked twice differs in nothing (moments: ${[...clean.between.moments].sort().join(', ') || 'none'}); a wrong figure, a missing row, a changed order and a name that the manager and the cashier no longer get are found`)
  } finally { forget(folder) }
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
