// D1 against Turso, statement by statement (design 2026-12-24, 10.4, and slice 3): the same statements run on both sides,
// each through the project's driver, and the two answers are compared. A difference fails the job unless it carries one of
// the EXPECTED keys of scripts/harness/sql_parity_run.cjs. The other items of 10.4 are in test-sql-parity-limits.cjs.
// D1 side: workerd's D1 with PARITY_D1=miniflare, else the node:sqlite double. Turso side: see sql_parity_run.cjs.
// Run: node scripts/test-sql-parity-behaviour.cjs
const { runSuite, safe, asJson } = require('./harness/sql_parity_run.cjs')
const { shimBackend, miniflareBackend } = require('./harness/sql_driver_backends.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')
const { loadFacade } = require('./harness/sql_parity_facade.cjs')

const DDL_ROUNDS = 20

const plain = (value) => JSON.parse(asJson(value))
const q = (sql, ...args) => ({ sql, args })

runSuite('sql-parity-behaviour', async ({ target, report, prefix: p }) => {
  const { isSqlError, createLibsqlDriver } = loadLibsql()
  const d1 = process.env.PARITY_D1 === 'miniflare' ? await miniflareBackend() : shimBackend()
  report.measured('d1-side', d1.name)
  try {
    let protocol = 'v3'
    const [probe] = await target.driver({ protocol }).independent([q('SELECT 1')])
    if (isSqlError(probe)) protocol = 'v2'
    report.measured('protocol', `the Turso side of this file uses ${protocol}`)
    const sides = { d1: d1.driver, turso: target.driver({ protocol }) }

    const errorOf = (error) => ({ code: error.code, guardCode: error.guardCode ?? null, raw: safe(error.raw || error.message) })
    const resultOf = (one) => ({ rows: plain(one.rows), changes: one.meta.changes, lastRowId: one.meta.lastRowId })

    async function run(side, statements, mode = 'independent') {
      try {
        const out = await sides[side][mode](statements)
        return out.map((one) => (isSqlError(one) ? { error: errorOf(one) } : resultOf(one)))
      } catch (error) {
        if (!isSqlError(error)) throw error
        return { error: errorOf(error) }
      }
    }
    const both = async (statements, mode) => ({ d1: await run('d1', statements, mode), turso: await run('turso', statements, mode) })

    /** What two answers must agree on. Error wording differs by design, so only the code and the guard code count. */
    const view = (answer, fields) => {
      const one = (result) => (result.error ? { error: [result.error.code, result.error.guardCode] } : Object.fromEntries(fields.map((field) => [field, result[field]])))
      return Array.isArray(answer) ? answer.map(one) : one(answer)
    }

    function judge(id, statements, d1Answer, tursoAnswer, expected) {
      const sql = statements.map((one) => one.sql)
      if (asJson(d1Answer) === asJson(tursoAnswer)) report.same(id, { statements: sql, answer: tursoAnswer })
      else report.difference(id, { statements: sql, d1: d1Answer, turso: tursoAnswer }, expected)
    }

    async function compare(id, statements, { mode = 'independent', fields = ['rows'], expected } = {}) {
      const answers = await both(statements, mode)
      judge(id, statements, view(answers.d1, fields), view(answers.turso, fields), expected)
      return answers
    }

    async function ddl(...statements) {
      for (const sql of statements) {
        for (const side of ['d1', 'turso']) {
          const [out] = await sides[side].independent([q(sql)])
          if (isSqlError(out)) throw new Error(`setup on ${side} refused "${sql.slice(0, 80)}": ${out.raw}`)
        }
      }
    }

    await report.item('G24-all-or-nothing', async () => {
      await ddl(`CREATE TABLE ${p}g24(id INTEGER PRIMARY KEY, code TEXT UNIQUE)`)
      const insert = (code) => q(`INSERT INTO ${p}g24(code) VALUES (?)`, code)
      await compare('G24-all-or-nothing', [insert('a'), insert('b'), insert('a')], { mode: 'atomic' })
      await compare('G24-nothing-left', [q(`SELECT code FROM ${p}g24 ORDER BY code`)])
    })

    await report.item('G26-lost-answer', async () => {
      await ddl(`CREATE TABLE ${p}g26(id INTEGER PRIMARY KEY, v TEXT)`)
      let sends = 0
      const losing = createLibsqlDriver({
        url: target.url, authToken: target.authToken, protocol,
        fetch: async (input, init) => {
          sends += 1
          await (await target.fetch(input, init)).text()
          throw new TypeError('fetch failed')
        },
      })
      const statement = q(`INSERT INTO ${p}g26(v) VALUES (?)`, 'once')
      const [out] = await losing.independent([statement])
      const rows = await target.raw(`SELECT count(*) AS n FROM ${p}g26`)
      const answer = { code: out.code ?? 'no error', retryable: out.retryable ?? null, sends, savedRows: rows[0].n }
      const wanted = { code: 'outcome_unknown', retryable: false, sends: 1, savedRows: 1 }
      if (asJson(answer) === asJson(wanted)) report.same('G26-lost-answer', { statements: [statement.sql], answer, note: 'saved once, reported as unknown, not sent again' })
      else report.difference('G26-lost-answer', { statements: [statement.sql], d1: wanted, turso: answer })
    })

    await report.item('G27-round-decimals', async () => {
      await compare('G27-round-expressions', [q('SELECT ROUND(2.675, 2) AS a, ROUND(1.005, 2) AS b, ROUND(-2.5) AS c, ROUND(0.1 + 0.2, 4) AS d, 7 / 2 AS e, 7.0 / 2 AS f, CAST(ROUND(1.15 * 10000) AS INTEGER) AS g, CAST(ROUND(4100 * 0.29 * 100) AS INTEGER) AS h, printf(\'%.4f\', 1.0 / 3) AS i, 0.1 * 3 AS j')])
      await ddl(`CREATE TABLE ${p}g27(id INTEGER PRIMARY KEY, amount REAL)`)
      await both([q(`INSERT INTO ${p}g27(amount) VALUES (0.1), (0.2), (0.3), (1.005), (2.675), (1000000.5), (-0.7)`)])
      await compare('G27-sums', [q(`SELECT SUM(amount) AS s, TOTAL(amount) AS t, AVG(amount) AS a, SUM(CAST(ROUND(amount * 10000) AS INTEGER)) AS c, ROUND(SUM(amount), 2) AS r FROM ${p}g27`)])
    })

    await report.item('G28-json', async () => {
      await compare('G28-json-functions', [q(`SELECT json_extract('{"a":[1,2],"b":"ក"}', '$.a[1]') AS a, '{"b":"ក"}' ->> 'b' AS b, '{"a":{"c":1}}' -> 'a' AS c, json_object('n', 1.5, 't', 'x', 'z', NULL) AS d, json_array(1, '2', NULL) AS e, json_set('{"a":1}', '$.b', 2) AS f, json_valid('{') AS g`)])
      await compare('G28-json-each-and-group', [q(`SELECT json_group_array(value) AS all_values, count(*) AS n FROM json_each('[3,1,2,"ខ"]')`)])
      await compare('G28-guard', [q("SELECT json_extract('[1]', '$[database_moved]')")], { fields: ['rows'] })
    })

    await report.item('G29-returning', async () => {
      await ddl(`CREATE TABLE ${p}g29(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, qty INTEGER DEFAULT 5)`)
      const answers = await compare('G29-returning', [
        q(`INSERT INTO ${p}g29(code) VALUES ('a'), ('b') RETURNING id, code, qty`),
        q(`UPDATE ${p}g29 SET qty = qty + 1 WHERE code = 'a' RETURNING qty`),
        q(`INSERT INTO ${p}g29(code, qty) VALUES ('a', 9) ON CONFLICT(code) DO UPDATE SET qty = excluded.qty RETURNING id, qty`),
        q(`DELETE FROM ${p}g29 WHERE code = 'b' RETURNING *`),
      ], { fields: ['rows', 'changes'] })
      const { createD1Facade } = loadFacade()
      const row = await createD1Facade(sides.turso).prepare(`UPDATE ${p}g29 SET qty = ? WHERE code = 'a' RETURNING qty`).bind(7).first()
      judge('G29-returning-through-facade', [q('UPDATE ... RETURNING qty, first()')], { qty: 7 }, plain(row))
      return answers
    })

    await report.item('G30-order-without-order-by', async () => {
      await ddl(`CREATE TABLE ${p}g30(id INTEGER PRIMARY KEY, grp TEXT, name TEXT)`, `CREATE INDEX ${p}g30_grp ON ${p}g30(grp, name)`, `CREATE TABLE ${p}g30b(name TEXT, extra INTEGER)`)
      await both([q(`INSERT INTO ${p}g30(id, grp, name) VALUES (5,'b','e'), (1,'c','d'), (4,'a','c'), (2,'b','a'), (3,'a','b')`)])
      await both([q(`INSERT INTO ${p}g30b VALUES ('c', 3), ('a', 1), ('e', 5)`)])
      await compare('G30-order-without-order-by', [
        q(`SELECT * FROM ${p}g30`),
        q(`SELECT name FROM ${p}g30`),
        q(`SELECT grp, count(*) AS n FROM ${p}g30 GROUP BY grp`),
        q(`SELECT DISTINCT grp FROM ${p}g30`),
        q(`SELECT name FROM ${p}g30 WHERE grp IN ('b','a')`),
        q(`SELECT g.id, b.extra FROM ${p}g30 g JOIN ${p}g30b b ON b.name = g.name`),
        q(`SELECT name FROM ${p}g30 UNION SELECT name FROM ${p}g30b`),
      ], { expected: 'order-without-order-by' })
    })

    await report.item('G31-last-id', async () => {
      await ddl(
        `CREATE TABLE ${p}g31(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE)`,
        `CREATE TABLE ${p}g31log(id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)`,
        `CREATE TRIGGER ${p}g31_ai AFTER INSERT ON ${p}g31 BEGIN INSERT INTO ${p}g31log(note) VALUES ('x'), ('y'), ('z'); END`,
      )
      const insert = (code) => q(`INSERT INTO ${p}g31(code) VALUES (?)`, code)
      await compare('G31-last-id', [insert('a'), insert('b'), q(`INSERT INTO ${p}g31(id, code) VALUES (500, 'c')`), insert('d')], { fields: ['lastRowId'] })
      await compare('G31-last-id-in-batch', [insert('e'), insert('f')], { mode: 'atomic', fields: ['lastRowId'] })
      await compare('G31-last-id-nothing-inserted', [q(`INSERT OR IGNORE INTO ${p}g31(code) VALUES ('a')`)], { fields: ['lastRowId'], expected: 'last-row-id-nothing-inserted' })
    })

    await report.item('G32-changes-and-triggers', async () => {
      await ddl(
        `CREATE TABLE ${p}g32(id INTEGER PRIMARY KEY, v INTEGER)`,
        `CREATE TABLE ${p}g32log(id INTEGER PRIMARY KEY, note TEXT)`,
        `CREATE TRIGGER ${p}g32_ai AFTER INSERT ON ${p}g32 BEGIN INSERT INTO ${p}g32log(note) VALUES ('i'); END`,
        `CREATE TRIGGER ${p}g32_au AFTER UPDATE ON ${p}g32 BEGIN INSERT INTO ${p}g32log(note) VALUES ('u'); END`,
        `CREATE TRIGGER ${p}g32_ad AFTER DELETE ON ${p}g32 BEGIN INSERT INTO ${p}g32log(note) VALUES ('d'); END`,
        `CREATE TABLE ${p}g32plain(id INTEGER PRIMARY KEY, v INTEGER)`,
      )
      const writes = (table) => [q(`INSERT INTO ${table}(id, v) VALUES (1, 1), (2, 2)`), q(`UPDATE ${table} SET v = v + 1`), q(`UPDATE ${table} SET v = 0 WHERE id = 99`), q(`DELETE FROM ${table} WHERE id = 1`)]
      await compare('G32-changes-without-triggers', writes(`${p}g32plain`), { fields: ['changes'] })
      const statements = writes(`${p}g32`)
      const answers = await both(statements)
      const counts = { d1: answers.d1.map((one) => one.changes), turso: answers.turso.map((one) => one.changes) }
      const onlyTriggerRows = counts.d1.every((n, i) => n >= counts.turso[i])
      judge('G32-changes-with-triggers', statements, counts.d1, counts.turso, onlyTriggerRows ? 'changes-count-triggers' : undefined)
      await compare('G32-trigger-rows', [q(`SELECT note, count(*) AS n FROM ${p}g32log GROUP BY note ORDER BY note`)])
    })

    await report.item('G33-changes-function', async () => {
      await ddl(`CREATE TABLE ${p}g33(id INTEGER PRIMARY KEY, v INTEGER)`, `CREATE TABLE ${p}g33n(n INTEGER)`)
      await compare('G33-changes-function', [
        q(`INSERT INTO ${p}g33(v) VALUES (1), (2), (3)`),
        q('SELECT changes() AS n'),
        q(`UPDATE ${p}g33 SET v = 9 WHERE v > 1`),
        q(`INSERT INTO ${p}g33n SELECT changes()`),
        q(`UPDATE ${p}g33 SET v = 0 WHERE v = 12345`),
        q(`INSERT INTO ${p}g33n SELECT changes()`),
        q(`SELECT n FROM ${p}g33n ORDER BY rowid`),
      ], { mode: 'atomic' })
    })

    await report.item('G34-big-integers', async () => {
      await ddl(`CREATE TABLE ${p}g34(id INTEGER PRIMARY KEY, i INTEGER)`)
      await both([q(`INSERT INTO ${p}g34 VALUES (1, 9007199254740993), (2, -9007199254740993), (3, 9223372036854775807)`)])
      await compare('G34-big-integers', [q(`SELECT i, typeof(i) AS t, CAST(i AS TEXT) AS exact FROM ${p}g34 ORDER BY id`)])
    })

    await report.item('G35-khmer-search', async () => {
      await ddl(`CREATE TABLE ${p}g35(id INTEGER PRIMARY KEY, name TEXT)`)
      await both([q(`INSERT INTO ${p}g35(name) VALUES ('ក្រែមលាបមុខ'), ('Cream B'), ('cream a'), ('សាប៊ូកក់សក់'), ('ÉCLAT'), ('éclat'), ('ខ្មែរ 10'), ('ខ្មែរ 9'), ('លេខ ១២')`)])
      await compare('G35-order', [q(`SELECT name FROM ${p}g35 ORDER BY name`), q(`SELECT name FROM ${p}g35 ORDER BY name COLLATE NOCASE, id`)])
      await compare('G35-case-and-like', [
        q(`SELECT lower(name) AS l, upper(name) AS u, length(name) AS n, instr(name, 'ែ') AS at FROM ${p}g35 ORDER BY id`),
        q(`SELECT id FROM ${p}g35 WHERE name LIKE '%cream%' ORDER BY id`),
        q(`SELECT id FROM ${p}g35 WHERE name LIKE '%ខ្មែ%' ORDER BY id`),
        q(`SELECT id FROM ${p}g35 WHERE name LIKE 'é%' ORDER BY id`),
      ])
    })

    await report.item('fts5-trigram', async () => {
      await ddl(`CREATE VIRTUAL TABLE ${p}fts USING fts5(name, tokenize='trigram')`)
      await both([q(`INSERT INTO ${p}fts(rowid, name) VALUES (1, 'ក្រែមលាបមុខ'), (2, 'Face cream'), (3, 'ក្រែមលាបដៃ ក្រែម'), (4, 'soap')`)])
      const match = (text) => q(`SELECT rowid AS id FROM ${p}fts WHERE ${p}fts MATCH ? ORDER BY rank, rowid`, `"${text}"`)
      await compare('fts5-trigram', [match('ក្រែម'), match('CREAM'), match('oap'), q(`SELECT rowid AS id FROM ${p}fts WHERE name LIKE '%លាប%' ORDER BY rowid`)])
    })

    await report.item('generated-columns', async () => {
      await ddl(`CREATE TABLE ${p}gen(a INTEGER, b TEXT, v INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL, s TEXT GENERATED ALWAYS AS (lower(b)) STORED)`, `CREATE INDEX ${p}gen_s ON ${p}gen(s)`)
      await compare('generated-columns', [q(`INSERT INTO ${p}gen(a, b) VALUES (2, 'AB')`), q(`SELECT * FROM ${p}gen WHERE s = 'ab'`), q(`UPDATE ${p}gen SET v = 1`)])
    })

    await report.item('without-rowid', async () => {
      await ddl(`CREATE TABLE ${p}wr(k TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID`)
      await compare('without-rowid', [q(`INSERT INTO ${p}wr VALUES ('b', 2), ('a', 1)`), q(`SELECT * FROM ${p}wr ORDER BY k`), q(`SELECT rowid FROM ${p}wr`)], { fields: ['rows', 'changes'] })
    })

    await report.item('sqlite-version', async () => {
      await compare('sqlite-version', [q('SELECT sqlite_version() AS v')], { expected: 'sqlite-version' })
    })

    await report.item('clock-subsec', async () => {
      const sql = q("SELECT typeof(unixepoch('now','subsec')) AS t, unixepoch('now','subsec') AS now, unixepoch('now','subsec') > unixepoch() - 1 AS after")
      const answers = await both([sql])
      const shape = ([one]) => (one.error ? view(one, []) : { type: one.rows[0].t, nearThisClock: Math.abs(one.rows[0].now - Date.now() / 1000) < 120, comparable: one.rows[0].after })
      judge('clock-subsec', [sql], shape(answers.d1), shape(answers.turso))
    })

    await report.item('triggers-write-shapes', async () => {
      const t = `${p}shape`
      const log = (event, row) => `INSERT INTO ${t}_log(e) VALUES ('${event}:' || ${row}.id || ':' || COALESCE(${row}.code, ''));`
      await ddl(
        `CREATE TABLE ${t}(id INTEGER PRIMARY KEY, code TEXT UNIQUE, qty INTEGER)`,
        `CREATE TABLE ${t}_kid(id INTEGER PRIMARY KEY, code TEXT, pid INTEGER REFERENCES ${t}(id) ON DELETE CASCADE)`,
        `CREATE TABLE ${t}_opt(id INTEGER PRIMARY KEY, code TEXT, pid INTEGER REFERENCES ${t}(id) ON DELETE SET NULL)`,
        `CREATE TABLE ${t}_log(n INTEGER PRIMARY KEY AUTOINCREMENT, e TEXT)`,
        `CREATE TRIGGER ${t}_bi BEFORE INSERT ON ${t} BEGIN ${log('before-insert', 'NEW')} END`,
        `CREATE TRIGGER ${t}_ai AFTER INSERT ON ${t} BEGIN ${log('insert', 'NEW')} END`,
        `CREATE TRIGGER ${t}_au AFTER UPDATE ON ${t} BEGIN ${log('update', 'NEW')} END`,
        `CREATE TRIGGER ${t}_ad AFTER DELETE ON ${t} BEGIN ${log('delete', 'OLD')} END`,
        `CREATE TRIGGER ${t}_kid_ad AFTER DELETE ON ${t}_kid BEGIN ${log('cascade', 'OLD')} END`,
        `CREATE TRIGGER ${t}_opt_au AFTER UPDATE ON ${t}_opt BEGIN ${log('set-null', 'NEW')} END`,
        `CREATE TABLE ${t}_deep(n INTEGER)`,
        `CREATE TRIGGER ${t}_deep_ai AFTER INSERT ON ${t}_deep WHEN NEW.n < 5 BEGIN INSERT INTO ${t}_deep VALUES (NEW.n + 1); END`,
      )
      const statements = [
        q(`INSERT INTO ${t}(id, code, qty) VALUES (1, 'a', 1), (2, 'b', 2)`),
        q(`INSERT INTO ${t}_kid(id, code, pid) VALUES (10, 'k', 2)`),
        q(`INSERT INTO ${t}_opt(id, code, pid) VALUES (20, 'o', 2)`),
        q(`UPDATE ${t} SET qty = 5 WHERE id = 1`),
        q(`INSERT INTO ${t}(id, code, qty) VALUES (1, 'a', 6) ON CONFLICT(id) DO UPDATE SET qty = excluded.qty`),
        q(`INSERT OR IGNORE INTO ${t}(id, code, qty) VALUES (3, 'a', 7)`),
        q(`INSERT OR REPLACE INTO ${t}(id, code, qty) VALUES (4, 'a', 8)`),
        q(`UPDATE ${t} SET id = 40 WHERE id = 4`),
        q(`DELETE FROM ${t} WHERE id = 2`),
        q(`INSERT INTO ${t}_deep VALUES (1)`),
      ]
      await compare('triggers-write-shapes', statements, { fields: ['rows'] })
      await compare('triggers-fired', [q(`SELECT e FROM ${t}_log ORDER BY n`), q(`SELECT id, code, qty FROM ${t} ORDER BY id`), q(`SELECT count(*) AS n FROM ${t}_deep`)])
    })

    await report.item('trigger-refusal-text', async () => {
      const texts = ['database_moved', 'stock_transaction_required', 'product_has_stock', 'lot has immutable transfer provenance', 'sale_amendments is append-only: correct an entry by appending a compensating entry, never by rewriting one', 'ស្តុក refused (100%): [a] "b" c']
      await ddl(`CREATE TABLE ${p}ref(id INTEGER PRIMARY KEY, n INTEGER)`, ...texts.map((text, i) => `CREATE TRIGGER ${p}ref_${i} BEFORE INSERT ON ${p}ref WHEN NEW.n = ${i} BEGIN SELECT RAISE(ABORT, '${text.replace(/'/g, "''")}'); END`))
      const { createD1Facade } = loadFacade()
      const facade = createD1Facade(sides.turso)
      for (const [i, text] of texts.entries()) {
        const statement = q(`INSERT INTO ${p}ref(n) VALUES (?)`, i)
        const [alone] = await run('turso', [statement])
        const batch = await run('turso', [q('SELECT 1'), statement], 'atomic')
        const thrown = await facade.batch([facade.prepare(statement.sql).bind(i)]).then(() => null, (error) => error)
        const [d1Answer] = await run('d1', [statement])
        const got = { alone: alone.error?.guardCode ?? null, inBatch: batch.error?.guardCode ?? null, facadeCarriesIt: Boolean(thrown?.message.includes(text)), d1: d1Answer.error?.guardCode ?? null }
        const wanted = { alone: text, inBatch: text, facadeCarriesIt: true, d1: text }
        if (asJson(got) === asJson(wanted)) report.same(`trigger-refusal-text-${i}`, { statements: [statement.sql], raw: alone.error.raw })
        else report.difference(`trigger-refusal-text-${i}`, { statements: [statement.sql], d1: d1Answer.error ?? d1Answer, turso: alone.error ?? alone, got, raised: text })
      }
    })

    await report.item('trigger-ddl-in-transaction', async () => {
      const t = `${p}ddl`
      const create = `CREATE TRIGGER ${t}_ai AFTER INSERT ON ${t} BEGIN INSERT INTO ${t}_log(v) VALUES (NEW.v); END`
      await ddl(`CREATE TABLE ${t}(v INTEGER)`, `CREATE TABLE ${t}_log(v INTEGER)`, create)
      const present = q(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = '${t}_ai'`)
      await compare('trigger-ddl-committed', [q(`DROP TRIGGER ${t}_ai`), q(`INSERT INTO ${t} VALUES (1)`), q(create), q(`INSERT INTO ${t} VALUES (2)`), q(`SELECT v FROM ${t}_log ORDER BY v`)], { mode: 'atomic' })
      await compare('trigger-ddl-rolled-back', [q(`DROP TRIGGER ${t}_ai`), q(`INSERT INTO ${t} VALUES (3)`), q(`INSERT INTO ${t}_missing VALUES (1)`)], { mode: 'atomic' })
      await compare('trigger-ddl-after-rollback', [present, q(`INSERT INTO ${t} VALUES (4)`), q(`SELECT v FROM ${t}_log ORDER BY v`)])
    })

    await report.item('trigger-ddl-time', async () => {
      const tables = Array.from({ length: 15 }, (_, i) => `${p}busy${i}`)
      const events = ['INSERT', 'UPDATE', 'DELETE']
      const names = tables.flatMap((table) => events.map((event) => ({ name: `${table}_${event[0]}`, sql: `CREATE TRIGGER ${table}_${event[0]} AFTER ${event} ON ${table} BEGIN SELECT 1; END` })))
      for (const table of tables) await target.raw(`CREATE TABLE ${table}(v INTEGER)`)
      for (const one of names) await target.raw(one.sql)
      const statements = [...names.map((one) => q(`DROP TRIGGER ${one.name}`)), ...names.map((one) => q(one.sql))]
      const times = []
      for (let round = 0; round < (target.real ? DDL_ROUNDS : 2); round += 1) {
        const started = performance.now()
        await sides.turso.atomic(statements)
        times.push(Math.round(performance.now() - started))
      }
      times.sort((a, b) => a - b)
      report.measured('trigger-ddl-time', `drop and create ${names.length} triggers in one transaction, ${times.length} times: median ${times[Math.floor(times.length / 2)]} ms, max ${times.at(-1)} ms (design 11.5: no-go over 1000 ms)`, { milliseconds: times })
    })

    await report.item('delete-parent-while-checks-postponed', async () => {
      const t = `${p}def`
      await ddl(
        `CREATE TABLE ${t}(id INTEGER PRIMARY KEY)`,
        `CREATE TABLE ${t}_restrict(pid INTEGER REFERENCES ${t}(id) ON DELETE RESTRICT)`,
        `CREATE TABLE ${t}_plain(pid INTEGER REFERENCES ${t}(id))`,
      )
      await both([q(`INSERT INTO ${t} VALUES (1), (2)`), q(`INSERT INTO ${t}_restrict VALUES (1)`), q(`INSERT INTO ${t}_plain VALUES (2)`)], 'atomic')
      const postponed = q('PRAGMA defer_foreign_keys=ON')
      await compare('delete-restrict-parent-postponed', [postponed, q(`DELETE FROM ${t} WHERE id = 1`), q(`DELETE FROM ${t}_restrict`)], { mode: 'atomic' })
      await compare('delete-plain-parent-postponed', [postponed, q(`DELETE FROM ${t} WHERE id = 2`), q(`DELETE FROM ${t}_plain`)], { mode: 'atomic' })
      await compare('delete-parents-after', [q(`SELECT id FROM ${t} ORDER BY id`)])
    })

    await report.item('loader-foreign-keys-off', async () => {
      const t = `${p}load`
      await ddl(`CREATE TABLE ${t}(id INTEGER PRIMARY KEY)`, `CREATE TABLE ${t}_kid(id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES ${t}(id))`)
      const orphan = (id) => q(`INSERT INTO ${t}_kid VALUES (?, 999)`, id)
      const loader = target.loader({ protocol })
      const loadedAtomic = await loader.atomic([orphan(1)]).then(() => 'accepted', (error) => error.code)
      const [alone] = await loader.independent([orphan(2), q('SELECT 1')])
      const [appAfter] = await run('turso', [orphan(3)])
      const [d1Answer] = await run('d1', [orphan(3)])
      const got = { loaderAtomic: loadedAtomic, loaderIndependent: isSqlError(alone) ? alone.code : 'accepted', appAfterwards: appAfter.error?.code ?? 'accepted' }
      const wanted = { loaderAtomic: 'accepted', loaderIndependent: 'accepted', appAfterwards: 'constraint' }
      if (asJson(got) !== asJson(wanted)) report.difference('loader-foreign-keys-off', { statements: [orphan(1).sql], d1: wanted, turso: got })
      else report.difference('loader-foreign-keys-off', { statements: [orphan(1).sql], d1: d1Answer.error?.code ?? 'accepted', turso: got }, 'foreign-keys-off-for-loader')
    })
  } finally {
    await d1.close()
  }
})
