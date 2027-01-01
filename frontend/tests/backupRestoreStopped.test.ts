// A restore that stopped, and one that is too large, on the REAL Backup page in both language packs.
//
//   stopped    the server calls a hold `stopped` when it failed or was silent for ten minutes. Whatever its phase, the banner says so and
//              offers Run again (the same backup, with the password and a confirmation) and Clear
//   running    offers neither: nobody ends a running restore by mistake
//   too large  the server refuses before anything changes; the page says so in the reader's language, what to do instead, and keeps saying it
//              until the next try. A copy brought from Google Drive that is too large is not offered for a restore at all
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, accessibleText, type MountedSurface, type MemoryNode } from './mountedComponentHarness.ts'

const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8'))])) as Record<string, Record<string, string>>
const BACKUP = 'backups/cloudflare/business-os-cloudflare-20261227-020000Z.json'
const PASSWORD = 'correct horse battery staple'
const user = { id: 1, username: 'admin', role_code: 'admin', role_permissions: { all: true } }
const harness = await createHarness({ observe: ['api/systemJobs.ts'] })
let failed = 0

type Held = Record<string, unknown> | null
async function mount(lang: string, held: Held, restore: () => Promise<unknown>, asUser: Record<string, unknown> = user) {
  const words = packs[lang]
  const notices: string[] = []
  const state = { held, restores: [] as Array<{ path: string; password: string; withoutBackup?: boolean }>, clears: 0 }
  ;(window as unknown as { api: Record<string, unknown> }).api = {
    queueBackupFolderRestore: async (path: string, { currentPassword: password, ...rest }: { currentPassword: string; withoutBackup?: boolean }) => { state.restores.push({ path, password, ...rest }); return restore() },
    getSystemJob: async () => ({ item: { id: 'job', status: 'completed', progress: 100, result: {} } }),
  }
  const surface = await harness.mount({
    component: 'components/utils-settings/Backup.tsx', props: {},
    app: { page: 'settings', t: (key: string) => words[key] || '', notify: (message: string) => { notices.push(message) }, hasPermission: () => true, hasFeature: () => true, user: asUser },
    doubles: { 'api/systemJobs.ts': {
      getBackupMaintenance: async () => ({ maintenance: state.held }),
      clearBackupMaintenance: async () => { state.clears += 1; state.held = null; return { cleared: true } },
    } },
  })
  return { surface, words, notices, state }
}
const buttons = (surface: MountedSurface, name: string): MemoryNode[] => surface.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node) === name)
const sentences = (text: string) => text.split(/(?<=[.។])\s+/).filter(Boolean)
const REFUSED = ['restore_too_large', 'restore_newer_version', 'restore_unreadable', 'restore_not_found', 'restore_parts_missing', 'restore_rows_refused', 'restore_data_changed', 'restore_import_open']
// Said only by the load into an empty database, never to this page (test-restore-refusals-agree-pure.cjs, ONLY_THE_LOAD).
const ONLY_THE_LOAD = ['restore_marks_differ']
const says = (surface: MountedSurface, text: string) => sentences(text).every((sentence) => surface.text().includes(sentence))
const done = async () => ({ job_id: 'job', item: { id: 'job', status: 'completed', progress: 100, result: {} } })
const refusedWith = (code: string) => async () => { throw Object.assign(new Error(packs.en[code]), { status: 409, code }) }

async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

try {
  for (const lang of ['en', 'km']) {
    const words = packs[lang]
    await check(`${lang}: a stopped restore can be run again or cleared, whatever its phase`, async () => {
      for (const phase of ['deleting', 'inserting', 'assets', 'failed']) {
        const { surface, state, notices } = await mount(lang, { mode: 'restore', phase, table: 'sales', backupKey: BACKUP, stopped: true }, async () => { state.held = null; return done() })
        try {
          assert.ok(says(surface, phase === 'failed' ? words.restore_maintenance_failed : words.restore_maintenance_stopped), `${phase}: the banner says it stopped`)
          assert.ok(!surface.text().includes(words.restore_maintenance_running), 'and not that it is running')
          assert.equal(buttons(surface, words.restore_maintenance_clear).length, 1)
          const again = buttons(surface, words.restore_run_again)
          assert.equal(again.length, 1)
          await surface.click(again[0])
          assert.deepEqual(state.restores, [], 'not without the password')
          assert.equal(notices.at(-1), words.current_password_required)
          await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
          await surface.click(again[0])
          assert.ok(says(surface, words.restore_run_again_confirm), 'it asks first')
          assert.ok(says(surface, words.restore_keep_page_open), 'and says to keep the page open')
          assert.deepEqual(state.restores, [])
          await surface.click(buttons(surface, words.restore_run_again).at(-1)!)
          await surface.settle()
          assert.deepEqual(state.restores, [{ path: BACKUP, password: PASSWORD }], 'the same backup again')
          assert.equal(buttons(surface, words.restore_run_again).length, 0, 'and the banner goes when it is done')
        } finally { await surface.unmount() }
      }
    })

    await check(`${lang}: a running restore offers neither`, async () => {
      for (const phase of ['deleting', 'inserting', 'assets']) {
        const { surface } = await mount(lang, { mode: 'restore', phase, backupKey: BACKUP, stopped: false }, done)
        try {
          assert.ok(surface.text().includes(words.restore_maintenance_running))
          assert.equal(buttons(surface, words.restore_run_again).length + buttons(surface, words.restore_maintenance_clear).length, 0)
        } finally { await surface.unmount() }
      }
    })

    await check(`${lang}: a restore that stopped names the backup made before it, and one that had not begun does not`, async () => {
      const saved = BACKUP.replace('020000Z', '030000Z')
      for (const [phase, named] of [['inserting', true], ['failed', true], ['saving', false]] as const) {
        const { surface } = await mount(lang, { mode: 'restore', phase, backupKey: BACKUP, presentBackup: saved, stopped: true }, done)
        try { assert.equal(surface.text().includes(words.restore_saved_before) && surface.text().includes(saved.split('/').pop()!), named, phase) } finally { await surface.unmount() }
      }
    })

    for (const code of REFUSED) await check(`${lang}: ${code} is said in the reader's language and stays readable until the next try`, async () => {
      let answer: () => Promise<unknown> = refusedWith(code)
      const { surface, notices, state } = await mount(lang, { mode: 'restore', phase: 'inserting', backupKey: BACKUP, stopped: true }, () => answer())
      const again = async () => {
        await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
        await surface.click(buttons(surface, words.restore_run_again)[0])
        await surface.click(buttons(surface, words.restore_run_again).at(-1)!)
        await surface.settle()
      }
      const panel = () => surface.findAll((node) => node.getAttribute('data-testid') === 'backup-restore-refused')
      try {
        assert.equal(panel().length, 0)
        await again()
        assert.equal(notices.at(-1), words[code], 'the sentence alone, not "Import failed"')
        assert.equal(panel().length, 1)
        assert.ok(says(surface, words[code]))
        assert.equal(buttons(surface, words.restore_maintenance_clear).length, 1, 'the stopped restore is still there to clear')
        answer = async () => { state.held = null; return done() }
        await again()
        assert.equal(panel().length, 0, 'the next try takes it away')
      } finally { await surface.unmount() }
    })

    await check(`${lang}: the present data could not be backed up: a second confirmation, and only a yes goes on without it`, async () => {
      let answer: () => Promise<unknown> = refusedWith('restore_backup_failed')
      const { surface, notices, state } = await mount(lang, { mode: 'restore', phase: 'inserting', backupKey: BACKUP, stopped: true }, () => answer())
      const first = async () => {
        await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
        await surface.click(buttons(surface, words.restore_run_again)[0])
        await surface.click(buttons(surface, words.restore_run_again).at(-1)!)
        await surface.settle()
      }
      try {
        await first()
        assert.deepEqual(state.restores, [{ path: BACKUP, password: PASSWORD }], 'the first request does not ask to go without')
        assert.ok(says(surface, words.restore_backup_failed) && says(surface, words.restore_without_backup_confirm), 'it says what happened and what is lost')
        assert.equal(notices.length, 0, 'the question is the notice')
        await surface.click(buttons(surface, words.cancel).at(-1)!)
        await surface.settle()
        assert.equal(state.restores.length, 1, 'no is no')
        await first()
        const saved = BACKUP.replace('020000Z', '030000Z')
        answer = async () => { state.held = null; return { job_id: 'job', item: { id: 'job', status: 'completed', progress: 100, result: { restore: { presentBackup: saved } } } } }
        await surface.click(buttons(surface, words.restore_without_backup).at(-1)!)
        await surface.settle()
        assert.deepEqual(state.restores.at(-1), { path: BACKUP, password: PASSWORD, withoutBackup: true })
        assert.ok(surface.text().includes(words.restore_saved_before) && surface.text().includes(saved.split('/').pop()!), 'a set that was made is named, to go back to')
      } finally { await surface.unmount() }
    })

    await check(`${lang}: stopped while it saved the present data: nothing is missing, and Run again goes without that backup`, async () => {
      const { surface, state } = await mount(lang, { mode: 'restore', phase: 'saving', backupKey: BACKUP, stopped: true }, done)
      try {
        assert.ok(says(surface, words.restore_maintenance_stopped))
        assert.equal(buttons(surface, words.restore_maintenance_clear).length, 0, 'there is no half state to accept')
        await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
        await surface.click(buttons(surface, words.restore_run_again)[0])
        assert.ok(says(surface, words.restore_without_backup_confirm))
        await surface.click(buttons(surface, words.cancel).at(-1)!)
        assert.equal(state.restores.length, 0)
        await surface.click(buttons(surface, words.restore_run_again)[0])
        await surface.click(buttons(surface, words.restore_without_backup).at(-1)!)
        await surface.settle()
        assert.deepEqual(state.restores, [{ path: BACKUP, password: PASSWORD, withoutBackup: true }])
        await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
        await surface.click(buttons(surface, words.restore_audit_pending_clear)[0])
        assert.ok(says(surface, words.restore_untouched_clear_confirm) && !says(surface, words.restore_maintenance_clear_confirm))
        await surface.click(buttons(surface, words.restore_audit_pending_clear).at(-1)!)
        await surface.settle()
        assert.equal(state.clears, 1)
      } finally { await surface.unmount() }
    })
  }

  await check('every administrator is offered Run again, whatever the username, and nobody else (the server refuses the others)', async () => {
    const manager = { id: 2, username: 'admin', role_code: 'manager', permissions: { backup: true, backup_restore: true } }
    for (const [who, offered] of [[{ ...user, username: 'front-desk' }, 1], [manager, 0]] as const) {
      const { surface } = await mount('en', { mode: 'restore', phase: 'inserting', backupKey: BACKUP, stopped: true }, done, who)
      try { assert.equal(buttons(surface, packs.en.restore_run_again).length, offered, who.role_code) } finally { await surface.unmount() }
    }
  })

  await check('the Worker sends the codes this page translates, with the English of the pack', async () => {
    const lib = readFileSync(new URL('../../cloudflare/src/lib/backup.ts', import.meta.url), 'utf8')
    const route = readFileSync(new URL('../../cloudflare/src/routes/backups.ts', import.meta.url), 'utf8')
    const sent = [...lib.matchAll(/RESTORE_(\w+)_CODE = '(\w+)'/g)].map((match) => [match[1], match[2]]).filter(([, code]) => !ONLY_THE_LOAD.includes(code))
    assert.deepEqual(sent.map(([, code]) => code).sort(), [...REFUSED, 'restore_backup_failed'].sort(), 'every refusal the Worker has is said by this page')
    for (const [name, code] of sent) {
      assert.ok(lib.includes(`RESTORE_${name}_CODE = '${code}'`) && lib.includes(`RESTORE_${name}_TEXT = '${packs.en[code]}'`), code)
    }
    assert.ok(lib.includes(`RESET_TOO_LARGE_CODE = 'reset_too_large'`) && lib.includes(`'${packs.en.reset_too_large}'`))
    for (const code of ['restore_still_running', 'restore_not_complete']) {
      assert.ok(route.includes(`{ code: '${code}', error: '${packs.en[code]}' }`), code)
      const { surface, notices } = await mount('km', { mode: 'restore', phase: 'inserting', backupKey: BACKUP, stopped: true }, async () => { throw Object.assign(new Error(packs.en[code]), { status: 409, code }) })
      try {
        await surface.type(surface.field('backup-maintenance-clear-password'), PASSWORD)
        await surface.click(buttons(surface, packs.km.restore_run_again)[0])
        await surface.click(buttons(surface, packs.km.restore_run_again).at(-1)!)
        await surface.settle()
        assert.ok(notices.at(-1)?.includes(packs.km[code]), notices.at(-1))
      } finally { await surface.unmount() }
    }
  })

  await check('a Google Drive copy that cannot be restored here is not offered for a restore', async () => {
    const page = readFileSync(new URL('../src/components/utils-settings/Backup.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const stage = page.slice(page.indexOf('const stageForRestore'), page.indexOf('const disconnect = async'))
    assert.match(stage, /if \(isRefusedSetCode\(refusal\)\) \{\n\s+onRestoreRefused\?\.\(refusal\)\n\s+return\n\s+\}/)
    assert.ok(stage.indexOf('isRefusedSetCode(refusal)') < stage.indexOf('onRestoreStaged?.(backupKey)'), 'asked before the copy is put in the restore box')
  })
} finally {
  await harness.close()
}

if (failed) process.exit(1)
