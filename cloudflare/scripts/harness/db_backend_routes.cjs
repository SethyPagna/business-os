'use strict'
// The route set both database-backend proofs drive (scripts/harness/db_backend_world.cjs): reads (till search, dashboard,
// backup page), writes with the request bodies the read-budget gate already uses (sale, cancel, return, stock session, adjust,
// lot Set, count approval), and a queued contacts bulk delete. Each step must end with the status named here, so a proof can
// never pass on refused requests.
const assert = require('node:assert/strict')
const { writeShapes, resetSequence } = require('../read-budget/writes.cjs')

const GETS = ['/api/products/search?query=Serum&pageSize=20', '/api/products/search?query=8850000001000&pageSize=20', '/api/dashboard/startup', '/api/backups']
const WRITES = ['w-sale-3-lines', 'w-sale-cancel-3-lines', 'w-return-3-lines', 'w-stock-session-5-lines', 'w-adjust', 'w-inventory-check-row-set', 'w-inventory-check-count-approve']

async function bulkDeleteContacts(world) {
  const ids = []
  for (const n of [1, 2, 3]) {
    await world.db.prepare('INSERT INTO suppliers(name, phone) VALUES(?, ?)').bind(`Bulk supplier ${n}`, `099000000${n}`).run()
    ids.push((await world.all('SELECT last_insert_rowid() AS id'))[0].id)
  }
  const started = await world.send('POST', '/api/suppliers/bulk-delete-jobs', { ids, reason: 'proof' })
  assert.equal(started.status, 202, `bulk delete: ${started.text.slice(0, 300)}`)
  const messages = world.queued.filter((m) => m.queue === 'business-os-import').map((m) => m.body)
  assert.ok(messages.length >= 1, 'the bulk delete was queued')
  await world.queue('business-os-import', messages)
  const left = await world.all(`SELECT COUNT(*) AS n FROM suppliers WHERE id IN (${ids.join(',')})`)
  assert.equal(left[0].n, 0, 'the queue consumer deleted the contacts')
}

async function routeSet(world) {
  resetSequence()
  const answers = []
  for (const url of GETS) {
    const answer = await world.send('GET', url)
    assert.equal(answer.status, 200, `GET ${url}: ${answer.text.slice(0, 300)}`)
    answers.push([url, answer.status])
  }
  const shapes = writeShapes()
  for (const id of WRITES) {
    const shape = shapes.find((s) => s.id === id)
    assert.ok(shape, `write shape ${id}`)
    const prepared = shape.prepare ? await shape.prepare(world) : undefined
    let last
    const out = await shape.run(world, async (method, url, body) => (last = await world.send(method, url, body)), prepared)
    const answer = out || last
    assert.ok(answer.status >= 200 && answer.status < 300, `${id}: ${answer.status} ${answer.text.slice(0, 300)}`)
    answers.push([id, answer.status])
  }
  await bulkDeleteContacts(world)
  return answers
}

/** A backup export and a whole restore of it, on a world booted without the large seed (the built-in admin signs the restore). */
async function backupRestore(world) {
  const sale = (number) => world.db.prepare('INSERT INTO sales (receipt_number, total_usd) VALUES (?, 5)').bind(number).run()
  await sale('RESTORE-BEFORE')
  const exported = await world.send('POST', '/api/backups', { type: 'export-cloudflare' })
  assert.equal(exported.status, 200, `export: ${exported.text.slice(0, 300)}`)
  await sale('RESTORE-AFTER')
  const restored = await world.send('POST', '/api/backups', { type: 'import-folder', sourceDir: exported.json.item.result.packageId, currentPassword: world.adminPassword })
  assert.equal(restored.status, 200, `restore: ${restored.text.slice(0, 300)}`)
  assert.deepEqual((await world.all('SELECT receipt_number FROM sales ORDER BY 1')).map((r) => r.receipt_number), ['RESTORE-BEFORE'])
  return restored.json.item.result.restore.summary.rowCount
}

module.exports = { routeSet, backupRestore }
