'use strict'
// Random writes over the whole real schema: rows inserted, changed, deleted, replaced, new ones under old numbers, unique
// values passed round, row numbers changed, parents renumbered with their children; parts of 1 to 500 rows with the source
// written on between them. The shop's gated and permit triggers are off the SOURCE only. Every run repeats from its seed.
// Run: node scripts/test-db-move-apply-fuzz-pure.cjs
// MOVE_FUZZ_SEED=<n> runs one seed (odd D1 to Turso, even back); with MOVE_FUZZ_REFUSE=1 both sides refuse by chance.
const assert = require('node:assert/strict')
const { loadMove } = require('./harness/move_capture_load.cjs')
const { master, newestOf, equalSides, apply, pair } = require('./harness/move_apply_world.cjs')

const ROUNDS = 25
const RUNS = [[1, 'd1', 'turso'], [2, 'turso', 'd1'], [3, 'd1', 'turso'], [4, 'turso', 'd1']]

const randomFrom = (seed) => { let state = seed >>> 0 || 1; return (n) => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state % n } }

/** A side that refuses one write in four and one read in twelve, for a reason a smaller part may help with. */
function byChance(end, chance) {
  const wrap = (driver) => driver && { ...driver, kind: driver.kind, atomic: (stmts, options) => {
    const write = stmts.some((one) => one.sql.includes('apply_pass=1'))
    if (chance(write ? 4 : 12) === 0) return Promise.reject(new SqlError({ code: write ? 'unknown' : 'too_large', retryable: false, raw: 'refused by chance' }))
    return driver.atomic(stmts, options)
  } }
  return { ...end, driver: wrap(end.driver), loader: wrap(end.loader) }
}
let SqlError

async function run(core, seed, fromKind, toKind, refuses) {
  const { from, to } = await pair(core, fromKind, toKind)
  const db = from.db
  for (const t of await core.shopTriggers(from.driver)) if (t.cls !== 'search') db.exec(`DROP TRIGGER "${t.name}"`)
  const rnd = randomFrom(seed)
  // SQLite's own random() would make a run impossible to repeat.
  db.function('random', () => rnd(1_000_000_000))
  const pick = (list) => list[rnd(list.length)]
  const plan = core.planSchema(master(db))
  const all = plan.tables.filter((t) => !t.virtual && t.name !== 'quota_usage').map((t) => t.name)
  // A table with a key that cannot be parked holds receipts, whose values never pass from row to row: left alone.
  const names = (await core.loadTables(from.driver, all)).filter((t) => t.keys.every((key) => key.park)).map((t) => t.name)
  const tables = new Map((await core.loadTables(from.driver, names)).map((t) => [t.name, t]))
  const info = new Map(names.map((n) => {
    const sql = plan.tables.find((t) => t.name === n).sql.replace(/--[^\n]*/g, ' ')
    const cols = db.prepare(`PRAGMA table_info("${n}")`).all().map((c) => {
      const lists = [...sql.matchAll(new RegExp(`\\b${c.name}\\s+IN\\s*\\(([^)]*)\\)`, 'gi'))].flatMap((m) => m[1].split(',').map((s) => s.trim())).filter((s) => /^('.*'|-?\d+)$/.test(s))
      lists.push(...[...sql.matchAll(new RegExp('\\b'+c.name+'\\s*=\\s*(\'[^\']*\'|\\d+)','gi'))].map((m)=>m[1]).filter((v)=>v!=="''"))
      return { ...c, lists, uuid: new RegExp('length\\(\\s*'+c.name+'\\s*\\)\\s*=\\s*36','i').test(sql), array: new RegExp('json_type\\(\\s*'+c.name+'\\s*\\)\\s*=\\s*\'array','i').test(sql), object: new RegExp('json_type\\(\\s*'+c.name+'\\s*\\)\\s*=\\s*\'object','i').test(sql), json: new RegExp(`json_(valid|type)\\(\\s*${c.name}`, 'i').test(sql) }
    })
    return [n, cols]
  }))
  const fkOf = (n) => db.prepare(`PRAGMA foreign_key_list("${n}")`).all()
  const fks = new Map(names.map((n) => [n, fkOf(n)]))
  const keyColumns = new Map(names.map((n) => [n, new Set(tables.get(n).keys.flatMap((k) => k.columns))]))
  const done = {}
  const failedInserts = {}
  const q = (sql, ...args) => { try { db.prepare(sql).run(...args); return true } catch (e) { q.last = e.message; return false } }
  const literal = (n, c) => {
    const fk = fks.get(n).find((f) => f.from === c.name)
    if (fk) {
      const row = db.prepare(`SELECT "${fk.to ?? 'id'}" AS v FROM "${fk.table}" ORDER BY random() LIMIT 1`).get()
      if (row && (c.notnull || rnd(4))) return typeof row.v === 'number' ? String(row.v) : `'${String(row.v).replace(/'/g, "''")}'`
      if (!c.notnull) return 'NULL'
    }
    if (c.uuid) return "'0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c" + '0' + rnd(6) + "'"
    if (c.array) return pick(["'[]'", "'[1]'"])
    if (c.object) return pick(["'{}'", '\'{"b":' + rnd(9) + '}\''])
    if (c.lists.length && !(c.json)) return !c.notnull && !rnd(4) ? 'NULL' : pick(c.lists)
    if (!c.notnull && !c.pk && !rnd(3)) return 'NULL'
    if (c.json) return pick(["'{}'", "'[]'", `'{"a":${rnd(9)}}'`])
    const small = keyColumns.get(n).has(c.name) ? 5 : 100
    if (/INT/i.test(c.type)) return /^(is_|has_)|registered|poisoned|active/.test(c.name) ? String(rnd(2)) : String(pick([rnd(small), rnd(small) + 1, 1]))
    if (/REAL|NUM|DEC|FLOA/i.test(c.type)) return pick([String(rnd(100)), `${rnd(100)}.5`, '0.1'])
    return pick([`'v${rnd(small)}'`, `'V${rnd(small)}'`, `' v${rnd(small)} '`, `'2026-01-0${1 + rnd(8)}'`, "'x''y'", `'it "${rnd(9)}"'`])
  }
  const gone = new Map()
  const intPk = (n) => { const p = info.get(n).filter((c) => c.pk); return p.length === 1 && /^INTEGER$/i.test(p[0].type) ? p[0].name : null }
  const insert = (n, verb = 'INSERT') => {
    for (let tries = 0; tries < 25; tries += 1) {
      const cols = info.get(n).filter((c) => c.name !== intPk(n) && (c.dflt_value === null || rnd(2)))
      const reuse = (gone.get(n) ?? []).length && rnd(2) ? pick(gone.get(n)) : null
      const names2 = [...(reuse === null ? [] : [tables.get(n).rid]), ...cols.map((c) => `"${c.name}"`)]
      const values = [...(reuse === null ? [] : [reuse]), ...cols.map((c) => literal(n, c))]
      if (q(names2.length ? `${verb} INTO "${n}"(${names2}) VALUES(${values})` : `${verb} INTO "${n}" DEFAULT VALUES`)) { done[n] = (done[n] ?? 0) + 1; return true }
    }
    failedInserts[n] = q.last
    return false
  }
  const some = (n) => { const t = tables.get(n); return db.prepare(`SELECT CAST(${t.rid} AS TEXT) AS r FROM "${n}" ORDER BY random() LIMIT 4`).all().map((x) => x.r) }
  const quotedRow = (n, r) => { const t = tables.get(n); return db.prepare(`SELECT ${t.columns.map((c, i) => `quote("${c}") AS c${i}`)} FROM "${n}" WHERE ${t.rid} = ${r}`).get() }
  const passes = { swap: 0, ring: 0, rebuilt: 0, renumber: 0, reuse: 0, parentMove: 0 }
  const tx = (work) => { db.exec('BEGIN; PRAGMA defer_foreign_keys = ON'); try { work(); db.exec('COMMIT'); return true } catch (e) { q.last = e.message; if (db.isTransaction) db.exec('ROLLBACK'); return false } }
  const rotate = (n, rows) => { // the key values of one unique key pass round, the rows keep their numbers and other values
    const t = tables.get(n)
    if (!t.keys.length || rows.length < 2) return false
    if (names.some((c) => fks.get(c).some((f) => f.table === n && f.to !== intPk(n)))) return false
    const key = pick(t.keys)
    const ip = intPk(n)
    const old = rows.map((r) => quotedRow(n, r))
    return tx(() => {
      for (const r of rows) db.exec(`DELETE FROM "${n}" WHERE ${t.rid} = ${r}`)
      rows.forEach((r, i) => {
        const donor = old[(i + 1) % rows.length]
        const values = t.columns.map((c, j) => (c === ip ? r : key.columns.includes(c) ? donor[`c${j}`] : old[i][`c${j}`]))
        db.exec(`INSERT INTO "${n}"(${t.rid}, ${t.columns.map((c) => `"${c}"`)}) VALUES(${[r, ...values]})`)
      })
    })
  }
  const ops = (n) => {
    const t = tables.get(n)
    const rows = some(n)
    const choice = rnd(14)
    if (rows.length < 2 || choice < 3) return insert(n)
    const r = rows[0]
    if (choice < 6) { const cols = info.get(n).filter((c) => c.name !== intPk(n)); if (!cols.length) return; const set = [pick(cols), pick(cols)].filter((c, i, l) => l.indexOf(c) === i); return q(`UPDATE "${n}" SET ${set.map((c) => `"${c.name}" = ${literal(n, c)}`)} WHERE ${t.rid} = ${r}`) }
    if (choice < 8) { if (q(`DELETE FROM "${n}" WHERE ${t.rid} = ${r}`)) { gone.set(n, [...(gone.get(n) ?? []), r].slice(-6)); return true } return false }
    if (choice === 8 && core.REPLACE_TABLES.includes(n)) return insert(n, 'INSERT OR REPLACE')
    if (choice === 8 || choice === 9) { if (rotate(n, rows.slice(0, 2))) passes.swap += 1; return }
    if (choice === 10) { if (rotate(n, rows.slice(0, 3))) passes.ring += 1; return }
    if (choice === 11) { if (rotate(n, rows)) passes.rebuilt += 1; return }
    const textParent = names.some((c) => fks.get(c).some((f) => f.table === n && f.to !== intPk(n)))
    if (choice >= 12 && ["products","customers","suppliers","delivery_contacts"].includes(n)) return
    if (choice >= 12 && textParent) return
    if (choice === 12) { if (q(`UPDATE "${n}" SET ${t.rid} = ${100000 + rnd(1e6)} WHERE ${t.rid} = ${r}`)) passes.renumber += 1; return }
    // the parent gets another number and its children go along, in one transaction, or stay (no action links to a text key)
    const children = names.flatMap((c) => fks.get(c).filter((f) => f.table === n && f.to === intPk(n)).map((f) => [c, f.from]))
    const next = 100000 + rnd(1e6)
    if (tx(() => { db.exec(`UPDATE "${n}" SET ${t.rid} = ${next} WHERE ${t.rid} = ${r}`); for (const [c, f] of children) db.exec(`UPDATE "${c}" SET "${f}" = ${next} WHERE "${f}" = ${r}`) })) passes.parentMove += 1
  }
  const linked = new Map(names.map((n) => [n, [...new Set([n, n, n, ...fks.get(n).map((f) => f.table), ...names.filter((c) => fks.get(c).some((f) => f.table === n))])].filter((x) => tables.has(x))]))
  const withLinks = names.filter((n) => fks.get(n).length || tables.get(n).keys.length)
  const chance = refuses ? randomFrom(seed * 7919) : null
  for (let round = 1; round <= ROUNDS; round += 1) {
    const root = pick(rnd(5) ? withLinks : names)
    for (let i = 0, n = 4 + rnd(24); i < n; i += 1) ops(pick(linked.get(root)))
    const size = pick([1, 1, 2, 3, 5, 9, 500])
    const where = `seed ${seed} (${fromKind} to ${toKind}), round ${round}, table ${root}, parts of ${size}`
    let result
    for (let call = 0; call < 400; call += 1) {
      to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(size))
      result = await apply(core, ...(chance ? [byChance(from, chance), byChance(to, chance)] : [from, to]), { untilMs: 0 })
      // A refusal the module could not get under is the next call's work.
      if (chance && ['refused_unknown', 'refused_too_large'].includes(result.stopped?.code)) continue
      if (result.whole || result.stopped) break
      if (!rnd(4)) ops(pick(linked.get(root)))
    }
    assert.equal(result.stopped, undefined, `${where}: ${JSON.stringify(result.stopped)}`)
    assert.deepEqual([result.whole, result.position], [true, newestOf(db)], `${where}: never whole`)
    equalSides(core, db, to.db, where)
  }
  console.log(`PASS random writes seed ${seed}, ${fromKind} to ${toKind}: ${ROUNDS} rounds, ${Object.keys(done).length} of ${names.length} tables written, passes ${JSON.stringify(passes)}`)
}

async function main() {
  const core = await loadMove()
  SqlError = core.SqlError
  const only = Number(process.env.MOVE_FUZZ_SEED)
  const runs = only ? [[only, ...(only % 2 ? ['d1', 'turso'] : ['turso', 'd1'])]] : RUNS
  for (const [seed, fromKind, toKind] of runs) {
    try { await run(core, seed, fromKind, toKind, Boolean(process.env.MOVE_FUZZ_REFUSE)) } catch (error) { console.error(`RED at seed ${seed}`); throw error }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
