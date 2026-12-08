'use strict'
// Count tasks, the reopen of a task that rests on a taken-back count runs ONE walk for both kinds (a task closed by the old automatic rule, a task that waits for approval). Differential: the statements of
// before the merge (copied here as the oracle, four statements and two walks) and today's reopenTaskStatements run on the same seeded world, each inside a transaction that is rolled back, and every column of the
// sessions, the items and the events, and the ids each UPDATE answered, must be equal. Seeded: open, waiting, closed by the old rule, hand-closed and approved tasks, outside counts, take-backs of several kinds.
// Then every plant of the new statements must turn the comparison red.
//
// Run: node scripts/test-inventory-check-reopen-one-walk-native.cjs
const assert = require('node:assert/strict')
const { buildWorld } = require('./harness/count-tasks-world.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const T = 'lib/inventoryCheckTasks.ts'
const failures = []
async function check(name, run) { try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) } }

const S = 'inventory_check_sessions', I = 'inventory_check_items'
const EV = 'INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)'

/** The four statements as they were before the merge (the oracle), built from the library's own predicates. */
function oldReopen(lib, src = '@src') {
  const { kindOf, finalCountSql, taskItemDoneSql, taskItemCountableSql, TASK_MEMBERSHIP } = lib
  const takenSql = `SELECT w.product_id AS product_id, w.updated_at AS at FROM ${I} w CROSS JOIN ${S} ws ON ws.id=w.session_id
    WHERE w.session_id=${src} AND w.branch_id=@branchId AND w.updated_at IS NOT NULL AND (@undo=1 OR w.state IN ('done','issue'))
      AND ws.organization_id IS @org AND ws.branch_id=w.branch_id AND ${kindOf('ws')} IS NOT 'stock_set_undo' AND json_extract(ws.scope_json,'$.restore') IS NOT 1`
  const gapSql = `SELECT k.product_id AS product_id, k.at AS at,
      (SELECT x.updated_at FROM ${I} x INDEXED BY inventory_check_items_product_latest CROSS JOIN ${S} xs ON xs.id=x.session_id
        WHERE x.product_id=k.product_id AND x.branch_id=@branchId AND x.updated_at<k.at AND ${finalCountSql('x', 'xs', '@org')} ORDER BY x.updated_at DESC LIMIT 1) AS l
    FROM (${takenSql}) k WHERE NOT ${taskItemDoneSql('k', '@branchId', 'k.at', '@org')}`
  const restedSql = (state) => `SELECT DISTINCT r.id AS id FROM (SELECT n.session_id AS id, n.product_id AS product_id FROM (${gapSql}) g
      CROSS JOIN ${I} n INDEXED BY inventory_check_items_product_latest ON n.product_id=g.product_id AND n.branch_id=@branchId AND n.updated_at IS NULL
      CROSS JOIN ${S} c ON c.id=n.session_id
    WHERE c.organization_id IS @org AND ${kindOf('c')}='${TASK_MEMBERSHIP}' AND c.branch_id=@branchId AND ${state} AND c.started_at<=g.at AND (g.l IS NULL OR c.started_at>g.l) LIMIT -1) r
    WHERE ${taskItemCountableSql('r')}`
  const autoClosed = `(SELECT json_extract(e.after_json,'$.auto') FROM inventory_check_events e WHERE e.session_id=t.id AND e.action='close' ORDER BY e.id DESC LIMIT 1) IS 1`
  const found = `SELECT e.session_id FROM inventory_check_events e CROSS JOIN ${S} k ON k.id=e.session_id WHERE e.actor_id=@actorId AND e.request_id>=@roFrom AND e.request_id<@roTo
        AND e.request_hash=@hash AND e.action='resume' AND e.created_at=@now AND k.organization_id IS @org AND k.branch_id=@branchId AND ${kindOf('k')}='${TASK_MEMBERSHIP}'`
  return [
    `${EV}
      SELECT t.id,NULL,@actorId,@actorName,'resume',@key||'-task-reopened-'||t.id,@hash,json_object('status','closed','revision',t.revision),
        json_object('status','open','revision',t.revision+1,'reopened',1,'cause',@cause,'by',${src}),json_object('sessionRevision',t.revision+1),@now
      FROM (${restedSql(`c.status='closed'`)}) r CROSS JOIN ${S} t ON t.id=r.id WHERE ${autoClosed}`,
    `UPDATE inventory_check_sessions SET status='open',revision=revision+1,updated_at=@now,closed_at=NULL WHERE id IN (${found}) AND status='closed' RETURNING id`,
    `${EV}
      SELECT t.id,NULL,@actorId,@actorName,'resume',@key||'-task-reopened-'||t.id,@hash,json_object('status','open','revision',t.revision),
        json_object('status','open','revision',t.revision+1,'reopened',1,'cause',@cause,'by',${src},'waiting',0),json_object('sessionRevision',t.revision+1),@now
      FROM (${restedSql(`c.status='open' AND c.approval_state='waiting'`)}) r CROSS JOIN ${S} t ON t.id=r.id WHERE t.status='open' AND t.approval_state='waiting'`,
    `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now WHERE id IN (${found}) AND status='open' AND approval_state='waiting' RETURNING id`,
  ]
}

function kit(edits = {}) {
  const w = buildWorld(edits)
  const ic = (who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
  const issue = async (products, branchId = 1) => { await sleep(4); const r = await ic('admin', 'POST', '/tasks', { branchId, requestId: w.rid('iss'), productIds: products }); assert.equal(r.status, 201, JSON.stringify(r.json)); return r.json.item.id }
  const count = async (products, leave = []) => {
    await sleep(4)
    const made = await ic('emp1', 'POST', '/sessions', { branchId: 1, requestId: w.rid('s'), productIds: products, scope: { membership: 'visible_page' } }); assert.equal(made.status, 201, JSON.stringify(made.json))
    const id = made.json.item.id
    for (const p of products.filter((x) => !leave.includes(x))) assert.equal((await ic('emp1', 'PATCH', `/sessions/${id}/items/${p}`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'done', counted_quantity: 10 })).status, 200)
    const closed = await ic('emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' }); assert.equal(closed.status, 200, JSON.stringify(closed.json))
    return id
  }
  const state = (id) => w.row("SELECT status,approval_state FROM inventory_check_sessions WHERE id=?", id)
  return { w, ic, issue, count, state }
}

/** The world: every kind of task, each resting on counts a take-back reaches. Returns the count sessions to take back and what each task must be. */
async function seed(k) {
  const { w, ic } = k
  const wait1 = await k.issue([100]), x1 = await k.count([100])
  const wait2 = await k.issue([101, 102]), x2 = await k.count([101, 102]); const x3 = await k.count([102]) // 102 stays covered by the later count x3
  const legacy = await k.issue([103]), x4 = await k.count([103])
  const hand = await k.issue([104]), x5 = await k.count([104])
  const approved = await k.issue([105]), x6 = await k.count([105])
  const open = await k.issue([106, 107]), x7 = await k.count([106], [])
  const mixedA = await k.issue([108]), mixedB = await k.issue([109]), mixedC = await k.issue([110]), mixedD = await k.issue([111]), x8 = await k.count([108, 109, 110, 111])
  for (const id of [wait1, wait2, legacy, hand, approved, mixedA, mixedB, mixedC, mixedD]) assert.equal(k.state(id).approval_state, 'waiting', `${id} waits`)
  const now = new Date().toISOString()
  for (const id of [legacy, mixedA, mixedC]) { // the old automatic rule closed these (stored rows of before 4 Dec)
    w.raw.prepare("UPDATE inventory_check_sessions SET status='closed',approval_state=NULL,waiting_at=NULL,closed_at=? WHERE id=?").run([now, id])
    w.raw.prepare("INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at) VALUES(?,NULL,1,'auto','close',?,'h','{}','{\"auto\":1}','{}',?)").run([id, `legacy-${id}`, now])
  }
  const closed = await ic('admin', 'PATCH', `/sessions/${hand}`, { expectedRevision: w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', hand).revision, requestId: w.rid('hc'), action: 'close' }); assert.equal(closed.status, 200, JSON.stringify(closed.json))
  const approve = await ic('admin', 'POST', `/tasks/${approved}/approve`, { requestId: w.rid('apr') }); assert.equal(approve.status, 200, JSON.stringify(approve.json))
  assert.equal(k.state(hand).status, 'closed'); assert.equal(k.state(approved).approval_state, 'approved'); assert.equal(k.state(open).status, 'open')
  return { takeBacks: { x1, x2, x3, x4, x5, x6, x7, x8 }, tasks: { wait1, wait2, legacy, hand, approved, open, mixedA, mixedB, mixedC, mixedD } }
}

const snapshot = (w) => ({ sessions: w.rows(`SELECT * FROM ${S} ORDER BY id`), items: w.rows(`SELECT * FROM ${I} ORDER BY session_id,product_id,branch_id`), events: w.rows('SELECT * FROM inventory_check_events ORDER BY id') })

/** Applies the take-back (the resume's own UPDATE), then the statements; returns what the database holds and the ids each UPDATE answered. Always rolled back. */
function applied(w, statements, params, src, undo) {
  const db = w.raw.db; db.exec('BEGIN')
  try {
    if (!undo) w.raw.prepare("UPDATE inventory_check_sessions SET status='open',revision=revision+1,updated_at=@now,closed_at=NULL WHERE id=@src").run({ src, now: params.now })
    const answers = statements.map((sql) => w.raw.prepare(sql).all({ ...params, src }).map((row) => String(row.id)))
    return { answers, ...snapshot(w) }
  } finally { db.exec('ROLLBACK') }
}

async function differential(k) {
  const lib = k.w.app.load(T), world = await seed(k), results = []
  const params = (src, extra = {}) => lib.reopenParams({ src, undo: false, cause: 'resumed', organization: null, branchId: 1, actorId: 71, actorName: 'admin', key: `k-${src}`, hash: 'h', now: new Date().toISOString(), ...extra })
  const oldStatements = oldReopen(lib), fresh = lib.reopenTaskStatements('@src')
  assert.equal(oldStatements.length, 4); assert.deepEqual([fresh.reopenedAt, fresh.waitingReopenedAt], [1, 2], 'the answer rows of the two UPDATEs')
  const compare = (name, src, extra, undo = false) => {
    const p = params(src, extra), before = snapshot(k.w)
    const a = applied(k.w, oldStatements, p, src, undo), b = applied(k.w, fresh.statements.map(({ sql }) => sql), p, src, undo)
    assert.deepEqual(snapshot(k.w), before, 'the comparison itself leaves no trace')
    const short = (rows) => rows.slice(before.events.length).map((e) => `${e.id}|${e.session_id}|${e.request_id}|${e.before_json}|${e.after_json}`)
    assert.deepEqual(short(b.events), short(a.events), `${name}: the new events, in order`)
    assert.deepEqual({ sessions: b.sessions, items: b.items, events: b.events }, { sessions: a.sessions, items: a.items, events: a.events }, `${name}: every column of the sessions, items and events`)
    assert.deepEqual([b.answers[fresh.reopenedAt], b.answers[fresh.waitingReopenedAt]], [a.answers[1], a.answers[3]], `${name}: the ids each UPDATE answered`)
    results.push({ name, closed: a.answers[1], waiting: a.answers[3], events: a.events.length - before.events.length })
  }
  for (const [name, src] of Object.entries(world.takeBacks)) compare(`take back ${name}`, src)
  for (const [name, src] of Object.entries(world.takeBacks)) compare(`undo-shaped ${name}`, src, { undo: 1, cause: 'set_undone' }, true)
  const by = (name) => results.find((r) => r.name === name)
  const { tasks } = world
  assert.deepEqual(by('take back x1').waiting, [tasks.wait1], 'a waiting task reopens'); assert.deepEqual(by('take back x1').closed, [])
  assert.deepEqual(by('take back x4').closed, [tasks.legacy], 'a task closed by the old rule reopens'); assert.deepEqual(by('take back x4').waiting, [])
  assert.deepEqual([by('take back x5').closed, by('take back x5').waiting, by('take back x6').closed, by('take back x6').waiting, by('take back x7').closed, by('take back x7').waiting], [[], [], [], [], [], []], 'a hand-closed, an approved and an open task never reopen')
  assert.deepEqual([by('take back x3').closed, by('take back x3').waiting], [[], []], 'a count later covered by another one reopens nothing')
  const mixed = by('take back x8'); assert.deepEqual([...mixed.closed].sort(), [tasks.mixedA, tasks.mixedC].sort()); assert.deepEqual([...mixed.waiting].sort(), [tasks.mixedB, tasks.mixedD].sort())
  assert.ok(mixed.events === 4, 'a take-back that reaches both kinds writes one event per task')
}

const MUTANTS = [
  ['a hand-closed task reopens too', T, "WHERE (t.status='closed' AND ${autoClosedSql('t')}) OR (t.status='open' AND t.approval_state='waiting')", "WHERE t.status='closed' OR (t.status='open' AND t.approval_state='waiting')"],
  ['the events are written in walk order, not closed kind first', T, " ORDER BY t.status<>'closed'`", '`'],
  ['a waiting task is not reopened', T, "c.status='closed' OR (c.status='open' AND c.approval_state='waiting')", "c.status='closed'"],
  ['a closed task is not reopened', T, "(c.status='closed' OR (c.status='open' AND c.approval_state='waiting'))", "(c.status='open' AND c.approval_state='waiting')"],
  ['an open task that does not wait reopens', T, ["c.status='closed' OR (c.status='open' AND c.approval_state='waiting')", "OR (t.status='open' AND t.approval_state='waiting')"], ["c.status='closed' OR c.status='open'", "OR t.status='open'"]],
  ['a closed task is recorded with the wrong before state', T, "json_object('status',t.status,'revision',t.revision)", "json_object('status','open','revision',t.revision)"],
  ['a waiting task loses its waiting mark in the event', T, "'by',${src},'waiting',0) END", "'by',${src}) END"],
]

async function main() {
  const fs = require('node:fs'), path = require('node:path')
  await check('the merged reopen equals the two-walk reopen on every column', async () => differential(kit()))
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  for (const [label, file, fromAll, toAll] of MUTANTS) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').replace(/\r\n/g, '\n')
    const froms = [].concat(fromAll), tos = [].concat(toAll)
    for (const from of froms) if (text.split(from).length !== 2) throw new Error(`mutant anchor missing: ${label}`)
    let killed = false
    try { await differential(kit({ [file]: froms.map((from, at) => [from, tos[at]]) })) } catch { killed = true }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
