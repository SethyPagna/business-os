'use strict'
// The SqlDriver contract suite. Any driver (D1 today, libSQL later) is run through the same checks:
//   const { runContract } = require('./sql_driver_contract.cjs'); await runContract(backend, { log })
// A backend is { name, driver, setup(sqls), raw(sql, args), foreignKeys, facts, close() } (see sql_driver_backends.cjs).
// Where a check pins something a provider decides (what D1 reports, not what we would like), the backend's `facts` carry the
// pinned answer, so a new provider must either match it or change the pin on purpose.
const assert = require('node:assert/strict')
const { loadSqlDriver } = require('./sql_driver_load.cjs')

const SCHEMA = [
  'CREATE TABLE c_items(id INTEGER PRIMARY KEY, code TEXT UNIQUE, qty INTEGER)',
  'CREATE TABLE c_log(id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)',
  'CREATE TRIGGER c_items_ai AFTER INSERT ON c_items BEGIN INSERT INTO c_log(note) VALUES (new.code); END',
  'CREATE TABLE c_plain(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)',
  'CREATE TABLE c_values(id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, b BLOB)',
  'CREATE TABLE c_guarded(id INTEGER PRIMARY KEY, x INTEGER)',
  "CREATE TRIGGER c_guard_bi BEFORE INSERT ON c_guarded WHEN new.x = 99 BEGIN SELECT RAISE(ABORT, 'contract_guard_code'); END",
  'CREATE TABLE c_parent(id INTEGER PRIMARY KEY)',
  'CREATE TABLE c_child(id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES c_parent(id))',
  'CREATE TABLE c_norowid(x TEXT, y TEXT)',
  'CREATE TABLE c_dup_a(id INTEGER PRIMARY KEY, name TEXT)',
  'CREATE TABLE c_dup_b(id INTEGER PRIMARY KEY, name TEXT)',
]

const insertItem = (code, qty = 1) => ({ sql: 'INSERT INTO c_items(code, qty) VALUES (?, ?)', args: [code, qty] })
const itemCodes = async (backend) => (await backend.raw('SELECT code FROM c_items ORDER BY code')).map((row) => row.code)
const bytesOf = (value) => (value instanceof Uint8Array ? [...value] : Array.isArray(value) ? value : null)

// With `onFailure` a failed check is reported there and the next one still runs; without it the first failure throws.
async function runContract(backend, { log = console.log, onFailure } = {}) {
  const { isSqlError } = loadSqlDriver()
  const { driver, facts } = backend
  let passed = 0
  const check = async (name, fn) => {
    try {
      await fn()
    } catch (error) {
      if (!onFailure) throw error
      onFailure(name, error)
      return
    }
    passed++
    log(`PASS ${backend.name}: ${name}`)
  }
  const isOutcome = (value) => !isSqlError(value) && Array.isArray(value.rows) && value.meta !== undefined

  await backend.setup(SCHEMA)

  await check('atomic success returns one result per statement, in order, and commits all', async () => {
    const results = await driver.atomic([insertItem('ok-a'), { sql: 'SELECT code FROM c_items WHERE code = ?', args: ['ok-a'] }, insertItem('ok-b')])
    assert.equal(results.length, 3)
    assert.deepEqual(results[1].rows, [{ code: 'ok-a' }])
    assert.deepEqual(await itemCodes(backend), ['ok-a', 'ok-b'])
  })

  for (const k of [0, 1, 2, 3]) {
    await check(`atomic: statement ${k} failing leaves steps before it absent${facts.reportsStepIndex ? ' and the error carries stepIndex' : ' (this backend names no step)'}`, async () => {
      const marker = `atomic-k${k}`
      const steps = [insertItem(`${marker}-0`), insertItem(`${marker}-1`), insertItem(`${marker}-2`), insertItem(`${marker}-3`)]
      steps[k] = insertItem('ok-a')
      await assert.rejects(driver.atomic(steps), (error) => {
        assert.ok(isSqlError(error), 'a SqlError, not a raw driver error')
        assert.equal(error.code, 'constraint')
        assert.equal(error.retryable, false)
        assert.match(error.raw, /UNIQUE constraint failed: c_items\.code/)
        assert.equal(error.stepIndex, facts.reportsStepIndex ? k : undefined)
        return true
      })
      const leftovers = (await itemCodes(backend)).filter((code) => code.startsWith(marker))
      assert.deepEqual(leftovers, [], 'no step of a failed atomic batch is visible')
      const logged = (await backend.raw('SELECT note FROM c_log WHERE note LIKE ?', [`${marker}%`])).map((row) => row.note)
      assert.deepEqual(logged, [], 'trigger writes of the failed batch are rolled back too')
    })
  }

  await check('atomic: a failing statement stops later ones from running', async () => {
    await assert.rejects(driver.atomic([insertItem('ok-a'), { sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['after-failure'] }]))
    assert.deepEqual(await backend.raw("SELECT v FROM c_plain WHERE v = 'after-failure'"), [])
  })

  await check('independent: one failing statement rejects only itself, the others commit', async () => {
    const out = await driver.independent([insertItem('ind-1'), insertItem('ok-a'), insertItem('ind-3')])
    assert.equal(out.length, 3)
    assert.ok(isOutcome(out[0]) && isOutcome(out[2]))
    assert.ok(isSqlError(out[1]) && out[1].code === 'constraint')
    assert.equal(out[1].stepIndex, undefined)
    assert.deepEqual((await itemCodes(backend)).filter((code) => code.startsWith('ind-')), ['ind-1', 'ind-3'])
  })

  await check('independent: it is never atomic (an earlier success survives a later failure)', async () => {
    const out = await driver.independent([insertItem('ind-keep'), { sql: 'SELECT * FROM c_no_such_table', args: [] }])
    assert.ok(isOutcome(out[0]))
    assert.ok(isSqlError(out[1]) && out[1].code === 'syntax_schema')
    assert.ok((await itemCodes(backend)).includes('ind-keep'))
  })

  await check('independent: results come back in statement order whatever finishes first', async () => {
    const out = await driver.independent([{ sql: 'SELECT 1 AS n', args: [] }, { sql: 'SELECT 2 AS n', args: [] }, { sql: 'SELECT 3 AS n', args: [] }])
    assert.deepEqual(out.map((one) => one.rows[0].n), [1, 2, 3])
  })

  if (facts.canSendUndefined) {
    await check('a refused value rejects only its own statement in independent, and names its step in atomic', async () => {
      const out = await driver.independent([{ sql: 'SELECT ? AS v', args: [undefined] }, { sql: 'SELECT 7 AS v', args: [] }])
      assert.ok(isSqlError(out[0]) && out[0].code === 'type')
      assert.equal(out[1].rows[0].v, 7)
      await assert.rejects(driver.atomic([insertItem('undef-0'), { sql: 'SELECT ?', args: [undefined] }]), (error) => isSqlError(error) && error.code === 'type' && error.stepIndex === 1)
      assert.deepEqual((await itemCodes(backend)).filter((code) => code.startsWith('undef-')), [])
    })
  }

  await check(`changes: D1 counts the rows a trigger wrote, and says so (pinned: insert with one trigger insert reports ${facts.triggerInsertChanges})`, async () => {
    const [plain] = await driver.independent([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['chg'] }])
    assert.equal(plain.meta.changes, 1)
    const [triggered] = await driver.independent([insertItem('chg-trigger')])
    assert.equal(triggered.meta.changesCountTriggers, facts.changesCountTriggers)
    assert.equal(triggered.meta.changes, facts.triggerInsertChanges)
    const [update] = await driver.independent([{ sql: "UPDATE c_plain SET v = v || 'x' WHERE v LIKE 'chg%'", args: [] }])
    assert.equal(update.meta.changes, 1)
    const [none] = await driver.independent([{ sql: "UPDATE c_plain SET v = 'z' WHERE v = 'nothing matches'", args: [] }])
    assert.equal(none.meta.changes, 0)
    const [read] = await driver.independent([{ sql: 'SELECT 1', args: [] }])
    assert.equal(read.meta.changes, 0)
  })

  await check('changes: the same numbers come out of atomic', async () => {
    const [plain, triggered] = await driver.atomic([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['chg-atomic'] }, insertItem('chg-atomic-trigger')])
    assert.equal(plain.meta.changes, 1)
    assert.equal(triggered.meta.changes, facts.triggerInsertChanges)
  })

  await check('lastRowId: the inserted rowid, a number, increasing; a trigger insert does not replace it', async () => {
    const [first] = await driver.independent([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['lr-1'] }])
    const [second] = await driver.independent([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['lr-2'] }])
    assert.equal(typeof first.meta.lastRowId, 'number')
    assert.equal(second.meta.lastRowId, first.meta.lastRowId + 1)
    const [row] = await backend.raw("SELECT id FROM c_plain WHERE v = 'lr-2'")
    assert.equal(second.meta.lastRowId, row.id)
    const [item] = await driver.independent([{ sql: 'INSERT INTO c_items(id, code, qty) VALUES (?, ?, 1)', args: [9000, 'lr-item'] }])
    assert.equal(item.meta.lastRowId, 9000, 'the outer statement rowid, not the trigger log row')
    const [explicit] = await driver.atomic([{ sql: 'INSERT INTO c_plain(id, v) VALUES (?, ?)', args: [777000, 'lr-explicit'] }])
    assert.equal(explicit.meta.lastRowId, 777000)
  })

  await check('meta: durations and row counts are numbers or null, servedBy names the provider', async () => {
    const [one] = await driver.independent([insertItem('meta-row')])
    for (const key of ['rowsRead', 'rowsWritten', 'durationMs']) assert.ok(one.meta[key] === null || (typeof one.meta[key] === 'number' && one.meta[key] >= 0), key)
    assert.match(one.meta.servedBy, new RegExp(`^${driver.kind}:`))
    assert.deepEqual(Object.keys(one.meta).sort(), ['changes', 'changesCountTriggers', 'durationMs', 'lastRowId', 'rowsRead', 'rowsWritten', 'servedBy'])
  })

  await check('value round trip: integers, floats, NULL, Khmer text and blobs come back as they went in', async () => {
    const numbers = [0, 1, -1, 2 ** 31, 2 ** 53 - 1, 2 ** 53, 2 ** 60, -(2 ** 53)]
    const floats = [0.1, -2.5, 1e300, 5e-324]
    let id = 1
    for (const value of numbers) {
      await driver.independent([{ sql: 'INSERT INTO c_values(id, i) VALUES (?, ?)', args: [id++, value] }])
    }
    for (const value of floats) {
      await driver.independent([{ sql: 'INSERT INTO c_values(id, r) VALUES (?, ?)', args: [id++, value] }])
    }
    const rows = await backend.raw('SELECT id, i, r, typeof(i) AS ti, typeof(r) AS tr FROM c_values WHERE id < ? ORDER BY id', [id])
    assert.deepEqual(rows.slice(0, numbers.length).map((row) => row.i), numbers)
    assert.ok(rows.slice(0, numbers.length).every((row) => row.ti === 'integer'), 'integral numbers are stored as INTEGER')
    assert.deepEqual(rows.slice(numbers.length).map((row) => row.r), floats)
    assert.ok(rows.slice(numbers.length).every((row) => row.tr === 'real'), 'fractional numbers are stored as REAL')
    const [nullRow] = await driver.atomic([{ sql: 'INSERT INTO c_values(id, i, r, t, b) VALUES (?, ?, ?, ?, ?)', args: [100, null, null, null, null] }])
    assert.equal(nullRow.meta.changes, 1)
    assert.deepEqual(await backend.raw('SELECT i, r, t, b FROM c_values WHERE id = 100'), [{ i: null, r: null, t: null, b: null }])
    const texts = ['សួស្តី ពិភពលោក', '', "it's \"quoted\"", 'line\nbreak', '🙂 mixed ខ្មែរ English']
    for (const [index, text] of texts.entries()) {
      await driver.independent([{ sql: 'INSERT INTO c_values(id, t) VALUES (?, ?)', args: [200 + index, text] }])
    }
    const [read] = await driver.independent([{ sql: 'SELECT id, t FROM c_values WHERE id >= 200 AND id < 300 ORDER BY id', args: [] }])
    assert.deepEqual(read.rows.map((row) => row.t), texts)
    const blobs = [[0, 1, 255], [], Array.from({ length: 1000 }, (_, i) => i % 256)]
    for (const [index, bytes] of blobs.entries()) {
      await driver.atomic([{ sql: 'INSERT INTO c_values(id, b) VALUES (?, ?)', args: [300 + index, new Uint8Array(bytes)] }])
    }
    const [blobRead] = await driver.independent([{ sql: 'SELECT id, b, typeof(b) AS tb FROM c_values WHERE id >= 300 AND id < 400 ORDER BY id', args: [] }])
    assert.ok(blobRead.rows.every((row) => row.tb === 'blob'), 'a Uint8Array is stored as BLOB')
    assert.deepEqual(blobRead.rows.map((row) => bytesOf(row.b)), blobs)
    assert.equal(facts.blobShape === 'array' ? blobRead.rows.every((row) => Array.isArray(row.b)) : blobRead.rows.every((row) => row.b instanceof Uint8Array), true, `blobs read back as ${facts.blobShape}`)
  })

  await check('value rules at the edge: booleans store as integer 0/1, safe bigint as integer', async () => {
    await driver.independent([{ sql: 'INSERT INTO c_values(id, i) VALUES (?, ?)', args: [400, true] }, { sql: 'INSERT INTO c_values(id, i) VALUES (?, ?)', args: [401, false] }, { sql: 'INSERT INTO c_values(id, i) VALUES (?, ?)', args: [402, 123n] }])
    const rows = await backend.raw('SELECT id, i, typeof(i) AS ti FROM c_values WHERE id BETWEEN 400 AND 402 ORDER BY id')
    assert.deepEqual(rows.map((row) => [row.i, row.ti]), [[1, 'integer'], [0, 'integer'], [123, 'integer']])
  })

  await check(`integers above 2^53 in SQL text read back as ${facts.aboveSafeIntegerReadsAs} (pinned: the provider rounds them to a double)`, async () => {
    await driver.independent([{ sql: 'INSERT INTO c_values(id, i) VALUES (500, 9007199254740993)', args: [] }])
    const [row] = await backend.raw('SELECT i, i = 9007199254740993 AS exact, typeof(i) AS ti FROM c_values WHERE id = 500')
    assert.equal(row.i, facts.aboveSafeIntegerReadsAs)
    assert.equal(row.exact, 1, 'the database itself stores it exactly')
    assert.equal(row.ti, 'integer')
  })

  await check(`duplicate column names: ${facts.duplicateColumns.description}`, async () => {
    const [three] = await driver.independent([{ sql: 'SELECT 1 AS x, 2 AS x, 3 AS x', args: [] }])
    assert.deepEqual(three.rows, [{ x: facts.duplicateColumns.lastWins ? 3 : 1 }])
    await driver.independent([{ sql: "INSERT INTO c_norowid(x, y) VALUES ('a', 'b')", args: [] }])
    const [star] = await driver.independent([{ sql: 'SELECT rowid AS __bos_rowid, * FROM c_norowid', args: [] }])
    assert.deepEqual(star.rows, [{ __bos_rowid: 1, x: 'a', y: 'b' }], 'the rowid-first star projection used by backup.ts keeps every column once')
    await driver.independent([{ sql: "INSERT INTO c_dup_a(id, name) VALUES (1, 'from-a')", args: [] }, { sql: "INSERT INTO c_dup_b(id, name) VALUES (1, 'from-b')", args: [] }])
    const [joined] = await driver.independent([{ sql: 'SELECT a.id, a.name, b.id, b.name FROM c_dup_a a JOIN c_dup_b b ON b.id = a.id', args: [] }])
    assert.deepEqual(joined.rows, [{ id: 1, name: facts.duplicateColumns.lastWins ? 'from-b' : 'from-a' }], 'a joined duplicate keeps one value; which one is the provider\'s rule')
    const [rowidJoin] = await driver.independent([{ sql: 'SELECT a.rowid AS __bos_rowid, a.*, b.* FROM c_dup_a a JOIN c_dup_b b ON b.id = a.id', args: [] }])
    assert.deepEqual(Object.keys(rowidJoin.rows[0]).sort(), ['__bos_rowid', 'id', 'name'])
  })

  await check('guard: RAISE(ABORT) surfaces as code guard with the raised text as guardCode, in both modes', async () => {
    const stmt = { sql: 'INSERT INTO c_guarded(x) VALUES (?)', args: [99] }
    const [one] = await driver.independent([stmt])
    assert.ok(isSqlError(one))
    assert.equal(one.code, 'guard')
    assert.equal(one.guardCode, 'contract_guard_code')
    assert.match(one.raw, /contract_guard_code/)
    await assert.rejects(driver.atomic([insertItem('guard-before'), stmt]), (error) => {
      assert.ok(isSqlError(error))
      assert.equal(error.code, 'guard')
      assert.equal(error.guardCode, 'contract_guard_code')
      assert.equal(error.stepIndex, facts.reportsStepIndex ? 1 : undefined)
      return true
    })
    assert.deepEqual((await itemCodes(backend)).filter((code) => code === 'guard-before'), [])
    const [fine] = await driver.independent([{ sql: 'INSERT INTO c_guarded(x) VALUES (?)', args: [1] }])
    assert.ok(isOutcome(fine), 'the trigger only refuses its own condition')
  })

  await check("guard: json_extract('[1]','$[code]') surfaces as code guard with that code, in both modes", async () => {
    const stmt = { sql: "SELECT json_extract('[1]', '$[contract_json_guard]')", args: [] }
    const [one] = await driver.independent([stmt])
    assert.ok(isSqlError(one))
    assert.equal(one.code, 'guard')
    assert.equal(one.guardCode, 'contract_json_guard')
    assert.equal(one.retryable, false)
    await assert.rejects(driver.atomic([insertItem('json-before'), stmt]), (error) => isSqlError(error) && error.guardCode === 'contract_json_guard' && error.stepIndex === (facts.reportsStepIndex ? 1 : undefined))
    assert.deepEqual((await itemCodes(backend)).filter((code) => code === 'json-before'), [])
  })

  await check('guard: ordinary failures carry no guardCode', async () => {
    const out = await driver.independent([insertItem('ok-a'), { sql: 'SELEC 1', args: [] }, { sql: 'SELECT * FROM c_missing', args: [] }])
    for (const one of out) {
      assert.ok(isSqlError(one))
      assert.equal(one.guardCode, undefined)
    }
    assert.deepEqual(out.map((one) => one.code), ['constraint', 'syntax_schema', 'syntax_schema'])
  })

  if (backend.foreignKeys) {
    await check('foreign key: a child row without a parent fails, and a valid one succeeds', async () => {
      const [bad] = await driver.independent([{ sql: 'INSERT INTO c_child(pid) VALUES (?)', args: [999] }])
      assert.ok(isSqlError(bad))
      assert.equal(bad.code, 'constraint')
      assert.match(bad.raw, /FOREIGN KEY constraint failed/)
      await driver.independent([{ sql: 'INSERT INTO c_parent(id) VALUES (?)', args: [1] }])
      const [good] = await driver.independent([{ sql: 'INSERT INTO c_child(pid) VALUES (?)', args: [1] }])
      assert.ok(isOutcome(good))
      await assert.rejects(driver.atomic([insertItem('fk-before'), { sql: 'INSERT INTO c_child(pid) VALUES (?)', args: [998] }]), (error) => isSqlError(error) && error.code === 'constraint' && /FOREIGN KEY/.test(error.raw) && error.stepIndex === (facts.reportsStepIndex ? 1 : undefined))
      assert.deepEqual((await itemCodes(backend)).filter((code) => code === 'fk-before'), [])
    })
  } else {
    await check('foreign key (off): the orphan child row is accepted, which is why the contract suite runs with foreign keys on', async () => {
      const [orphan] = await driver.independent([{ sql: 'INSERT INTO c_child(pid) VALUES (?)', args: [999] }])
      assert.ok(isOutcome(orphan))
    })
  }

  await check('retryable: false for every deterministic failure in both modes; legacyTextRetry is the backend fact (D1 only)', async () => {
    const kinds = [
      ['unique', insertItem('ok-a'), facts.legacyTextRetry.unique],
      ['syntax', { sql: 'SELEC 1', args: [] }, facts.legacyTextRetry.syntax],
      ['guard', { sql: 'INSERT INTO c_guarded(x) VALUES (?)', args: [99] }, facts.legacyTextRetry.guard],
      ['json guard', { sql: "SELECT json_extract('[1]', '$[contract_json_guard]')", args: [] }, facts.legacyTextRetry.jsonGuard],
    ]
    for (const [name, one, legacy] of kinds) {
      const [viaIndependent] = await driver.independent([one])
      const viaAtomic = await driver.atomic([one]).then(() => null, (error) => error)
      for (const error of [viaIndependent, viaAtomic]) {
        assert.ok(isSqlError(error), `${name}: a SqlError`)
        assert.equal(error.retryable, false, `${name}: a deterministic failure is never retryable`)
        assert.equal(error.legacyTextRetry, legacy, `${name}: legacyTextRetry`)
      }
    }
  })

  await check('readOnly: a batch of reads gives the same rows with the option as without', async () => {
    const reads = [{ sql: 'SELECT code FROM c_items WHERE code = ?', args: ['ok-a'] }, { sql: 'SELECT count(*) AS n FROM c_items', args: [] }]
    const plain = await driver.atomic(reads)
    const readOnly = await driver.atomic(reads, { readOnly: true })
    assert.deepEqual(readOnly.map((one) => one.rows), plain.map((one) => one.rows))
    assert.deepEqual(readOnly[0].rows, [{ code: 'ok-a' }])
  })

  if (backend.dropNext) {
    await check('a lost answer: a write is outcome_unknown and never retryable, a read is a retryable network error, in both modes', async () => {
      const write = { sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['lost-answer'] }
      const read = { sql: 'SELECT count(*) AS n FROM c_plain', args: [] }
      const expectLost = (error, code, retryable, label) => {
        assert.ok(isSqlError(error), `${label}: a SqlError`)
        assert.equal(error.code, code, `${label}: code`)
        assert.equal(error.retryable, retryable, `${label}: retryable`)
        assert.equal(error.legacyTextRetry, facts.legacyTextRetry.drop, `${label}: legacyTextRetry`)
      }
      backend.dropNext()
      expectLost((await driver.independent([write]))[0], 'outcome_unknown', false, 'independent write')
      backend.dropNext()
      expectLost(await driver.atomic([write]).then(() => null, (error) => error), 'outcome_unknown', false, 'atomic write')
      backend.dropNext()
      expectLost((await driver.independent([read]))[0], 'network', true, 'independent read')
      backend.dropNext()
      expectLost(await driver.atomic([read], { readOnly: true }).then(() => null, (error) => error), 'network', true, 'readOnly atomic read')
    })
  }

  return { passed }
}

module.exports = { runContract }
