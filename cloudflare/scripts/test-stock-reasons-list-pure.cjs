'use strict'
// The shop's list of reasons (settings.inventory_saved_reasons, lib/stockReason.ts) and what each one counts as (owner, A274): no loss, broken or lost.
// Only an administrator marks a reason. Nobody else, no older page and no approval can change or wipe a mark; a rename takes it along. The real routes over every migration.
// Run (from cloudflare/): node scripts/test-stock-reasons-list-pure.cjs
const assert = require('node:assert/strict')
const { createLotSetWorld } = require('./harness/lot_set_world.cjs')

const boss = createLotSetWorld({ admin: true })
const staff = createLotSetWorld()
const asking = createLotSetWorld({ actor: { permissions: JSON.stringify({ inventory: 'review' }) } })
let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`, error) }
}
const URL = '/api/inventory/reasons'
const FIRST = { Broken: 'broken', Correction: 'none', Expired: 'broken', Missing: 'lost', 'Return damaged': 'broken' }
const stored = (f) => JSON.parse(f.raw.prepare("SELECT value FROM settings WHERE key='inventory_saved_reasons'").get()?.value ?? 'null')
const have = (f, items) => f.raw.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('inventory_saved_reasons',?)").run(JSON.stringify(items))
/** Label and mark of every reason for a stock change, as the list answers them. */
const marks = (items) => Object.fromEntries(items.filter((item) => item.type === 'adjust').map((item) => [item.label, item.counts_as]))
const ok = (answer) => { assert.equal(answer.status, 200, JSON.stringify(answer.body)); return answer.body }
const list = async (w, f) => ok(await w.call(f, 'GET', URL)).items
const save = async (w, f, items) => ok(await w.call(f, 'PUT', URL, { items })).items
const lastLine = (f) => { const row = f.raw.prepare("SELECT action, details FROM audit_logs WHERE entity='inventory_reason' ORDER BY id DESC LIMIT 1").get(); return { action: row.action, ...JSON.parse(row.details) } }
/** What a page that does not know the field sends back. */
const olderPage = (items) => items.map(({ type, label }) => ({ type, label }))
const adjust = (...labels) => labels.map((label) => ({ type: 'adjust', label }))

async function main() {
  await check('a shop without a list has the first one, marked, and staff see it too', async () => {
    const f = staff.world()
    assert.deepEqual(marks(await list(staff, f)), FIRST)
    assert.equal(stored(f), null, 'reading writes nothing')
  })

  await check('a shop with its own reasons keeps them unmarked, and gets the first ones it lacks', async () => {
    const f = staff.world()
    have(f, [...adjust('expired', 'Shelf 3'), { type: 'transfer', label: 'Restock' }])
    const items = await list(staff, f)
    assert.deepEqual(marks(items), { Broken: 'broken', Correction: 'none', expired: null, Missing: 'lost', 'Return damaged': 'broken', 'Shelf 3': null })
    assert.deepEqual(items.find((item) => item.type === 'transfer'), { type: 'transfer', label: 'Restock' }, 'only a reason for a stock change has a mark')
  })

  await check('an administrator marks a reason, and clears a mark; the History line says which one', async () => {
    const f = boss.world()
    have(f, adjust('Shelf 3'))
    const items = await list(boss, f)
    let now = await save(boss, f, items.map((item) => (item.label === 'Shelf 3' ? { ...item, counts_as: 'lost' } : item)))
    assert.deepEqual(marks(now), { ...FIRST, 'Shelf 3': 'lost' })
    assert.deepEqual(lastLine(f), { action: 'update', count: 6, marks: 'Shelf 3: not set -> lost' })
    now = await save(boss, f, now.map((item) => (item.label === 'Shelf 3' ? { ...item, counts_as: null } : item)))
    assert.deepEqual([marks(now)['Shelf 3'], lastLine(f).marks], [null, 'Shelf 3: lost -> not set'])
    now = await save(boss, f, now.map((item) => (item.label === 'Missing' ? { ...item, counts_as: 'used' } : item)))
    assert.equal(marks(now).Missing, 'lost', 'a mark that does not exist changes nothing')
    assert.deepEqual(marks(await list(boss, f)), { ...FIRST, 'Shelf 3': null })
  })

  await check('anybody else may add and delete, and no mark moves by it', async () => {
    const f = staff.world()
    let now = await save(staff, f, [...(await list(staff, f)).map((item) => ({ ...item, counts_as: 'none' })), { type: 'adjust', label: 'Shelf 3', counts_as: 'none' }])
    assert.deepEqual(marks(now), { ...FIRST, 'Shelf 3': null }, 'the sent marks are not taken, the new reason has none')
    assert.deepEqual(lastLine(f), { action: 'update', count: 6 })
    now = await save(staff, f, now.filter((item) => item.label !== 'Missing'))
    assert.deepEqual([Object.keys(marks(now)).includes('Missing'), lastLine(f).marks], [false, 'Missing: lost -> removed'])
    now = await save(staff, f, [...now, { type: 'adjust', label: 'Missing', counts_as: 'none' }])
    assert.equal(marks(now).Missing, null, 'added again it waits for the administrator')
  })

  await check('a page that does not know the marks sends the list without them, and every mark stays, for an administrator too', async () => {
    for (const w of [staff, boss]) {
      const f = w.world()
      const now = await save(w, f, [...olderPage(await list(w, f)), ...adjust('Shelf 3')])
      assert.deepEqual(marks(now), { ...FIRST, 'Shelf 3': null })
    }
  })

  await check('a rename takes the mark along; "Old: note" is renamed too, and counted; the History line has both names', async () => {
    const f = staff.world()
    for (const [id, reason] of [[1, 'Missing: box 2'], [2, ' missing '], [3, 'Missing from delivery'], [4, 'Went missing: two']]) {
      f.raw.prepare("INSERT INTO inventory_movements(id,product_id,branch_id,movement_type,quantity,reason) VALUES(?,1,1,'remove',1,?)").run(id, reason)
    }
    const impact = ok(await staff.call(f, 'GET', `${URL}/impact?type=adjust&from=Missing&to=Gone`))
    assert.deepEqual([impact.configured, impact.target_exists, impact.linked_records], [true, false, 2])
    const answer = ok(await staff.call(f, 'POST', `${URL}/replace`, { type: 'adjust', from: 'Missing', to: 'Gone', scope: 'linked' }))
    const { Missing, ...rest } = FIRST
    assert.deepEqual([marks(answer.items), answer.changed], [{ ...rest, Gone: Missing }, 2])
    assert.deepEqual(f.raw.prepare('SELECT reason FROM inventory_movements ORDER BY id').all().map((row) => row.reason), ['Gone: box 2', 'Gone', 'Missing from delivery', 'Went missing: two'])
    assert.deepEqual(lastLine(f), { action: 'replace', type: 'adjust', from: 'Missing', to: 'Gone', scope: 'linked', changed: 2, marks: 'Missing: lost -> removed; Gone: new -> lost' })
  })

  await check('renamed to a reason that exists: that one keeps its own mark', async () => {
    const f = staff.world()
    const answer = ok(await staff.call(f, 'POST', `${URL}/replace`, { type: 'adjust', from: 'Missing', to: 'correction', scope: 'saved_only' }))
    const { Missing, ...rest } = FIRST
    assert.deepEqual([Missing, marks(answer.items)], ['lost', rest])
    const again = ok(await staff.call(f, 'POST', `${URL}/replace`, { type: 'adjust', from: 'correction', to: 'CORRECTION', scope: 'saved_only' }))
    assert.equal(marks(again.items).CORRECTION, 'none', 'another spelling of the same reason')
  })

  await check('a list that waits for approval carries no marks, and its approval keeps the ones in force', async () => {
    const f = asking.world()
    have(f, [{ type: 'adjust', label: 'Expired', counts_as: 'broken' }, { type: 'adjust', label: 'Missing', counts_as: 'lost' }])
    f.raw.exec("INSERT INTO users(id,username,name,password) VALUES(7,'stock-user','Stock User','unused')")
    const answer = await asking.call(f, 'PUT', URL, { items: [{ type: 'adjust', label: 'Expired', counts_as: 'none' }, { type: 'adjust', label: 'Shelf 3', counts_as: 'none' }] })
    assert.equal(answer.status, 202, JSON.stringify(answer.body))
    const row = f.raw.prepare('SELECT * FROM pending_actions ORDER BY id DESC LIMIT 1').get()
    assert.deepEqual(JSON.parse(row.payload_json), { items: adjust('Expired', 'Shelf 3') })
    // Meanwhile the administrator changes a mark: the approval keeps the one in force then, also for a request queued by an older Worker with marks in it.
    have(f, [{ type: 'adjust', label: 'Expired', counts_as: 'lost' }, { type: 'adjust', label: 'Missing', counts_as: 'lost' }])
    row.payload_json = JSON.stringify({ items: [{ type: 'adjust', label: 'Expired', counts_as: 'none' }, { type: 'adjust', label: 'Shelf 3', counts_as: 'none' }] })
    await asking.load('lib/reviewApply.ts').applyApprovedPendingAction(f.env, row, { id: 7, name: 'Boss' }, undefined, () => {})
    assert.deepEqual(marks(stored(f)), { Expired: 'lost', 'Shelf 3': null })
  })

  await check('whoever may lower stock can read the list, and nothing else of Inventory opens by it', async () => {
    const f = staff.world(), usual = staff.actor.permissions
    try {
      for (const [permissions, opens] of [[{ products: true }, true], [{ inventory: true, 'inventory:view': false }, true], [{ inventory: 'review', 'inventory:view': false }, true],
        [{ products: true, 'products:merge_duplicates': false }, false], [{ products: 'review' }, false], [{ pos: true, sales: true }, false], [{}, false]]) {
        const who = staff.actor.permissions = JSON.stringify(permissions)
        const answer = await staff.call(f, 'GET', URL)
        assert.equal(answer.status, opens ? 200 : 403, who)
        if (opens) assert.deepEqual(marks(answer.body.items), FIRST, who)
        for (const other of [`${URL}/impact?type=adjust&from=Missing`, '/api/inventory/movements', '/api/inventory/unsorted-losses']) assert.equal((await staff.call(f, 'GET', other)).status, 403, `${who} ${other}`)
        if (!permissions.inventory) assert.equal((await staff.call(f, 'PUT', URL, { items: [] })).status, 403, who)
      }
    } finally { staff.actor.permissions = usual }
  })

  await check('the general settings route leaves the list to an administrator', async () => {
    const { firstChangedAdminOnlySettingKey } = staff.load('lib/settingsAdminKeys.ts')
    const list = JSON.stringify(adjust('Missing'))
    const changed = (key, value) => firstChangedAdminOnlySettingKey([key], { inventory_saved_reasons: list }, () => value)
    assert.equal(changed('inventory_saved_reasons', '[]'), 'inventory_saved_reasons')
    assert.equal(changed(' Inventory_Saved_Reasons', '[]'), ' Inventory_Saved_Reasons')
    assert.equal(changed('inventory_saved_reasons', list), null, 'sent back unchanged')
  })

  await check('a damaged stored text is an empty list, not an error', async () => {
    const f = staff.world()
    for (const value of ['', 'null', '{', '{"a":1}', '[null,{"label":""},{"label":7},"x"]']) {
      f.raw.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('inventory_saved_reasons',?)").run(value)
      const { 7: seven, ...rest } = marks(await list(staff, f))
      assert.deepEqual([rest, seven ?? null], [FIRST, null], value)
    }
  })

  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
