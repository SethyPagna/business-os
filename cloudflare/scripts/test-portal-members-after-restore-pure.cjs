'use strict'
// What staff did with a website member travels with the backup, and after a restore of any backup staff can go on with the member.
// A real backup, a real restore and the real routes of Contacts > Members (harness/restore_world.cjs).
// Run: node scripts/test-portal-members-after-restore-pure.cjs
const assert = require('node:assert/strict')
const { bundleRoutes, openWorld, migrationNames, PASSWORD } = require('./harness/restore_world.cjs')

const HISTORY_UPDATE = 342
const number = (name) => Number(name.slice(0, 4))
// `missing`: the updates the shop had not had when the backup was made. `kept`: the history after the restore, the newest first.
const BACKUPS = {
  'made by this version': { missing: () => false, kept: ['pause'] },
  'made before the history existed, by a shop that had every other update': { missing: (name) => number(name) === HISTORY_UPDATE, kept: ['resume', 'pause'], left: true },
  'made before the history existed and everything after it': { missing: (name) => number(name) >= HISTORY_UPDATE, kept: [] },
}

async function main() {
  const { backups, backupLib, portalMembers } = await bundleRoutes()
  for (const [name, { missing, kept, left }] of Object.entries(BACKUPS)) {
    const world = openWorld({ leaveOut: missing })
    Object.assign(world.env, { PORTAL_ABUSE_HMAC_SECRET: 'NOT-A-REAL-portal-value-of-32-chars-or-more', PORTAL_TELEGRAM_BOT_TOKEN: '123456:TEST', PORTAL_TELEGRAM_WEBHOOK_SECRET: 'NOT-A-REAL-webhook-value-of-32-chars-or-more' })
    world.sqlite.exec(`INSERT INTO settings(key,value) VALUES('customer_portal_telegram_signin_enabled','true'),('customer_portal_telegram_bot_name','123456:example_test_bot');
      INSERT INTO portal_accounts(id,name,phone,member_code,status) VALUES(5,'Member','012345678','W-7KQ4-M9XD','active')`)
    const member = async () => (await world.request(portalMembers, 'GET', '/?state=all')).body.items[0]
    const history = async () => (await world.request(portalMembers, 'GET', '/5/history')).body.items.map((line) => line.action)
    const act = async (action) => {
      const answer = await world.request(portalMembers, 'POST', '/5/actions', { action, version: (await member()).version })
      assert.equal(answer.status, 200, `${name}: ${action}: ${answer.text}`)
    }

    const updates = migrationNames().filter(missing)
    if (!updates.length) await act('pause')
    const set = await backupLib.createCloudflareBackup(world.env, 'manual')
    const saved = updates.length ? { status: 'active', version: 0 } : await member()
    for (const update of updates) world.migrate(update)
    if (updates.length) await act('pause')
    await act('resume')

    const answer = await world.request(backups, 'POST', '/', { type: 'import-folder', sourceDir: set.key, currentPassword: PASSWORD })
    assert.equal(answer.status, 200, answer.text)
    assert.equal(world.hold(), null)
    const now = await member()
    assert.deepEqual([now.status, now.version], [saved.status, saved.version], `${name}: the member of the backup`)
    assert.deepEqual(await history(), kept, `${name}: the history`)
    assert.equal(answer.text.includes('"tablesNotInBackup":["portal_member_events"]'), Boolean(left), `${name}: a history that stays is named in the answer`)

    const steps = now.status === 'active' ? ['pause', 'resume', 'close'] : ['resume', 'pause', 'close']
    for (const step of steps) await act(step)
    assert.deepEqual(await history(), [...steps].reverse().concat(kept), name)
    console.log(`ok  a backup ${name}: ${kept.length} lines of history, and staff can go on`)
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
