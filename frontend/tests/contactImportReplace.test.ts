// Replacing saved contacts from a file: a column that is not in the file never empties what is saved. Mounts the real import window.
// Run: node tests/contactImportReplace.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { createHarness } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
after(() => harness.close())

async function importFile(content: string, choose: Array<[string, string]>) {
  const jobs: Array<{ policy: { conflictMode: string; fieldRules: Record<string, string> } }> = []
  const notices: string[] = []
  const t = (key: string) => en[key] ?? key
  ;(window as unknown as { api: unknown }).api = {
    openCSVDialog: async () => ({ content, name: 'contacts.csv' }),
    createImportJob: async (job: (typeof jobs)[number]) => { jobs.push(job); throw new Error('stop here') },
  }
  const surface = await harness.mount({
    component: 'components/contacts/ContactImportModal.tsx',
    app: { t, language: 'en', user: { id: 1, role_code: 'admin' }, settings: {}, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', notify: (message: unknown) => { notices.push(String(message)) } },
    props: { type: 'customer', t, notify: (message: unknown) => { notices.push(String(message)) }, onClose() {}, onDone() {} },
    doubles: {},
  })
  const button = (label: string) => surface.find((n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') === label || n.textContent.trim() === label), label)
  await surface.click(button(en.choose_csv_file))
  await surface.waitFor(() => surface.text().includes('contacts.csv'), 'the file')
  await surface.settle()
  for (const [field, option] of choose) {
    await surface.click(button(field))
    await surface.settle()
    await surface.click(surface.find((n) => n.getAttribute('role') === 'option' && n.textContent.trim() === option, option))
    await surface.settle()
  }
  const start = surface.findAll((n) => n.tagName === 'BUTTON' && String(n.getAttribute('class')).includes('btn-primary flex-1'))[0]
  await surface.click(start)
  await surface.settle()
  await surface.unmount()
  return { jobs, notices }
}

const overwrite: Array<[string, string]> = [[en.contacts_import_default_conflict_action, en.contacts_import_conflict_overwrite]]
const replaceAll: Array<[string, string]> = [[en.contacts_import_detail_handling, en.contacts_import_detail_use_imported]]

for (const [name, choice] of [['Overwrite', overwrite], ['Merge that replaces every field', replaceAll]] as const) {
  test(`${name}: a file without addresses is refused in words, and nothing is sent`, async () => {
    const { jobs, notices } = await importFile('name,phone\nDara,012345678\n', [...choice])
    assert.equal(jobs.length, 0)
    assert.ok(notices.includes(en.contacts_import_would_empty), notices.join(' / '))
  })
  test(`${name}: missing columns are sent as "keep what is saved"`, async () => {
    const { jobs } = await importFile('name,phone,address\nDara,012345678,St 1\n', [...choice])
    assert.equal(jobs.length, 1)
    for (const column of ['email', 'gender']) assert.equal(jobs[0].policy.fieldRules[column], 'keep_existing', column)
    assert.notEqual(jobs[0].policy.fieldRules.phone, 'keep_existing')
  })
}

test('Overwrite: options in numbered columns are sent without a rule that keeps the saved ones', async () => {
  const { jobs } = await importFile('name,phone,contact_label_1,contact_address_1\nDara,012345678,Home,St 1\n', overwrite)
  assert.equal(jobs.length, 1)
  assert.deepEqual([jobs[0].policy.conflictMode, jobs[0].policy.fieldRules.contact_options, jobs[0].policy.fieldRules.address], ['overwrite', undefined, undefined])
})

test('filling empty fields stays possible with any file', async () => {
  const { jobs } = await importFile('name,phone\nDara,012345678\n', [])
  assert.equal(jobs.length, 1)
})

test('our own file: the window says that the contact options are left out', async () => {
  const { jobs, notices } = await importFile('Name,Phone,Contact options\nDara,012345678,[Home] Dara | St 271\n', overwrite)
  assert.ok(notices.includes(en.contacts_import_options_left_out), notices.join(' / '))
  assert.equal(jobs.length, 0)
})
