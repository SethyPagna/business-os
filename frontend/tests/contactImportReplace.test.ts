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
  test(`${name}: a file without addresses is sent, with a rule that keeps the rest`, async () => {
    for (const file of ['name,phone\nDara,012345678\n', 'name,gender\nDara,female\n', 'name,notes\nDara,VIP\n']) {
      const { jobs } = await importFile(file, [...choice])
      assert.equal(jobs.length, 1, file)
      assert.deepEqual([jobs[0].policy.fieldRules.email, jobs[0].policy.fieldRules.company], ['keep_existing', 'keep_existing'], file)
    }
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
  assert.equal(jobs.length, 1)
})

test('the server asks before empty cells empty saved values: the window with that question opens, and is read again each time', async () => {
  const t = (key: string) => en[key] ?? key, notices: string[] = []
  let approved = 0, reviews = 0
  const emptied = { values: 1, contacts: 1, list: 'a', rows: [{ row: 2, name: 'Dara', fields: ['email'] }] }
  ;(window as unknown as { api: unknown }).api = {
    openCSVDialog: async () => ({ content: 'name,phone,email\nDara,012345678,\n', name: 'contacts.csv' }),
    createImportJob: async () => ({ job: { id: 'job-1' } }), uploadImportJobCsv: async () => ({}), startImportJob: async () => ({}),
  }
  const surface = await harness.mount({
    component: 'components/contacts/ContactImportModal.tsx',
    app: { t, language: 'en', user: { id: 1, role_code: 'admin' }, settings: {}, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', notify: (message: unknown) => { notices.push(String(message)) } },
    props: { type: 'customer', t, notify: (message: unknown) => { notices.push(String(message)) }, onClose() {}, onDone() {} },
    doubles: { 'api/importJobsTransport.ts': {
      getImportJob: async () => ({ status: 'awaiting_review', summary: {} }),
      approveImportJob: async () => { approved += 1; throw Object.assign(new Error('This file would empty 1 saved value of 1 contact.'), { status: 409, code: 'import_contacts_emptied' }) },
      getImportJobReview: async () => { reviews += 1; return { rows: [], total: 0, unresolvedContactConflicts: 0, emptied } },
      updateImportJobDecisions: async () => ({}),
    } },
  })
  const button = (label: string) => surface.find((n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') === label || n.textContent.trim() === label), label)
  await surface.click(button(en.choose_csv_file))
  await surface.waitFor(() => surface.text().includes('contacts.csv'), 'the file')
  await surface.settle()
  await surface.click(surface.findAll((n) => n.tagName === 'BUTTON' && String(n.getAttribute('class')).includes('btn-primary flex-1'))[0])
  await surface.waitFor(() => surface.text().includes('Dara'), 'the question with the contact in it')
  assert.deepEqual([approved, notices.filter((notice) => /would empty/.test(notice))], [1, []], 'asked in the window, not in a notice')
  const before = reviews
  await surface.click(surface.findAll((n) => n.tagName === 'BUTTON' && String(n.getAttribute('class')).includes('btn-primary')).at(-1)!)
  await surface.waitFor(() => approved === 2, 'the second press')
  await surface.settle()
  assert.ok(reviews > before + 1, `read before the press is sent (${before}), and again after the server asked: ${reviews}`)
  assert.ok(surface.text().includes('Dara'), 'the question is still there')
  await surface.unmount()
})
