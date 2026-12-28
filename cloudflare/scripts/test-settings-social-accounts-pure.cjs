// POST /api/settings with the website's accounts: the real route on the migrated schema.
//
// Wrong implementations this file catches:
//   - a link is stored without a check (before 28 Dec 2026 a script link in customer_portal_facebook answered 200);
//   - a list edited from an older copy, or saved at the same moment by two people, replaces the other person's new account without a word;
//   - a page from before the list overwrites the first account of a list it does not know;
//   - the older one-account fields fall behind the list, so an older page shows a removed or hidden account;
//   - saving a list writes rows that did not change, or refuses a save for older fields the page never named.
//
// Run: node scripts/test-settings-social-accounts-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`FAIL ${name}: ${String(error.message).split(/\r?\n/).slice(0, 4).join(' | ')}`)
  }
}

const base = openDb(loadAll())
let beforeBatch = null
let reads = 0
let writes = []
const db = {
  staging: base,
  prepare(sql) {
    if (/^\s*SELECT/i.test(sql)) reads += 1
    return base.prepare(sql)
  },
  async batch(items) {
    if (beforeBatch) { const act = beforeBatch; beforeBatch = null; act() }
    writes = items.filter((item) => /INSERT INTO settings/.test(item.sql)).map((item) => item.params.key)
    return base.batch(items)
  },
  exec: (sql) => base.exec(sql),
}

let sessionUser = null
const cache = new Map()
const overrides = {
  '../lib/db': { getDb: (env) => env.DB },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', sessionUser); return next() } },
  '../lib/audit': {
    get changedFields() { return load('lib/audit.ts').changedFields },
    get auditChangeColumns() { return load('lib/audit.ts').auditChangeColumns },
    get isSecretShapedAuditKey() { return load('lib/audit.ts').isSecretShapedAuditKey },
    audit: async () => {},
  },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
}
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const sourcePath = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  const localRequire = (request) => {
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }
  new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
  return mod.exports
}

// The page's own modules, so what the editor really sends is what the route is asked.
const PAGE = path.join(__dirname, '..', '..', 'frontend', 'src')
const pageCache = new Map()
function loadPage(file) {
  if (pageCache.has(file)) return pageCache.get(file).exports
  const mod = { exports: {} }
  pageCache.set(file, mod)
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file }).outputText
  new Function('require', 'module', 'exports', output)((request) => loadPage(path.resolve(path.dirname(file), request)), mod, mod.exports)
  return mod.exports
}
const editor = loadPage(path.join(PAGE, 'components/catalog/portalSocialAccountsDraft.ts'))
const website = loadPage(path.join(PAGE, 'components/catalog/portalSocialLinks.ts'))
const portal = require('./harness/load_portal_route.cjs')

const app = load('routes/settings.ts').default
const KEY = 'customer_portal_social_accounts'
const ADMIN = { id: 1, username: 'owner', permissions: JSON.stringify({ all: true }), role_code: 'admin', role_permissions: null }
const EDITOR = { id: 2, username: 'editor', permissions: JSON.stringify({ customer_portal: true }), role_code: null, role_permissions: null }
const FAQ_ONLY = { id: 3, username: 'faq', permissions: JSON.stringify({ portal_faq: true }), role_code: null, role_permissions: null }

async function save(body, user = EDITOR) {
  sessionUser = user
  reads = 0
  writes = []
  const res = await app.request('/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { DB: db }, { waitUntil() {}, passThroughOnException() {} })
  return { status: res.status, body: await res.json() }
}
const stored = (key) => base.prepare('SELECT value FROM settings WHERE key = @key').get({ key })?.value
const reset = () => base.prepare("DELETE FROM settings WHERE key LIKE 'customer_portal_%'").run({})
const seed = (key, value, updatedAt = '2020-01-01 00:00:00') => base.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (@key, @value, @updatedAt)').run({ key, value, updatedAt })
const page = (id, link, extra = {}) => ({ id, use: 'page', app: 'facebook', name: '', link, ...extra })
const list = (rev, items) => JSON.stringify({ rev, items })
/** What the page sends for a list it opened at number `opened`, made from what is stored now. */
const savedFrom = (opened, items) => JSON.stringify({ rev: opened + 1, items, from: load('lib/portalSocialAccounts.ts').storedAccountsText(stored) })
const storedItems = () => JSON.parse(stored(KEY)).items

async function main() {
  await check('a page from before the list: a script link, another site or a very long name in an older field is refused, and nothing is written', async () => {
    reset()
    for (const [key, value] of [
      ['customer_portal_facebook', 'javascript:alert(1)'], ['customer_portal_website', 'http://leang.example'], ['customer_portal_contact_telegram', 'https://evil.example/x'],
      ['customer_portal_contact_phone', 'call me'], ['customer_portal_facebook_label', 'x'.repeat(200)],
    ]) {
      const res = await save({ [key]: value, customer_portal_intro: 'Hello' })
      assert.equal(res.status, 400, `${key} = ${value}`)
      assert.equal(res.body.code, 'invalid_social_account')
      assert.ok(res.body.error.length > 10 && res.body.error.length < 90, res.body.error)
      assert.equal(stored(key), undefined)
    }
    assert.equal(stored('customer_portal_intro'), undefined, 'the whole save is refused, not half of it')
  })

  await check('a good value in an older field is still saved as before while the shop has no list', async () => {
    reset()
    const res = await save({ customer_portal_facebook: 'https://www.facebook.com/share/1EuXg47WiG', customer_portal_telegram: '@leang', customer_portal_facebook_label: 'Facebook', customer_portal_contact_phone: '' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(stored('customer_portal_telegram'), '@leang')
  })

  await check('a page from before that fell back on the public answer: the hidden values it sends back empty stay stored; a named clear clears', async () => {
    reset()
    const map = '<iframe src="https://www.google.com/maps/embed?pb=1"></iframe>'
    const hidden = { customer_portal_facebook: 'https://www.facebook.com/leang', customer_portal_facebook_label: 'Main shop', customer_portal_show_facebook: 'false', customer_portal_google_maps_embed: map, customer_portal_show_google_map: 'false', customer_portal_address_link: 'https://maps.example/x' }
    for (const [key, value] of Object.entries(hidden)) seed(key, value)
    const blanks = { customer_portal_facebook: '', customer_portal_facebook_label: 'Facebook', customer_portal_google_maps_embed: '', customer_portal_intro: 'Hello' }
    const res = await save(blanks)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    for (const [key, value] of Object.entries(hidden)) assert.equal(stored(key), value, key)
    assert.deepEqual(writes, ['customer_portal_intro'])
    assert.deepEqual(res.body.keys, ['customer_portal_intro'])
    await save({ customer_portal_address_link: '' })
    assert.equal(stored('customer_portal_address_link'), '', 'control: a value that is shown is cleared as before')
    await save({ customer_portal_google_maps_embed: '', clearKeys: ['customer_portal_google_maps_embed'] })
    assert.equal(stored('customer_portal_google_maps_embed'), '')
  })

  await check('a bad value stored long ago does not stop another change', async () => {
    reset()
    seed('customer_portal_facebook', 'javascript:alert(1)')
    const res = await save({ customer_portal_facebook: 'javascript:alert(1)', customer_portal_intro: 'Hello' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(stored('customer_portal_intro'), 'Hello')
  })

  await check('the first list: links cleaned, saved with number 1, and the older fields hold the first shown account of each app', async () => {
    reset()
    seed('customer_portal_facebook', 'https://facebook.com/old')
    const res = await save({ [KEY]: savedFrom(0, [page('a', '@leang', { name: 'Main shop' }), page('b', 'm.facebook.com/leangwholesale', { name: 'Wholesale' }), { id: 'c', use: 'chat', app: 'phone', name: '', link: '012 345 678', hidden: true }]) })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(JSON.parse(stored(KEY)).rev, 1)
    assert.deepEqual(storedItems().map((item) => item.link), ['https://www.facebook.com/leang', 'https://www.facebook.com/leangwholesale', '012345678'])
    assert.equal(stored('customer_portal_facebook'), 'https://www.facebook.com/leang')
    assert.equal(stored('customer_portal_facebook_label'), 'Main shop')
    assert.deepEqual([stored('customer_portal_contact_phone'), stored('customer_portal_show_contact_phone')], ['012345678', 'false'])
    assert.equal(res.body.saved[KEY], stored(KEY), 'the answer carries what was stored')
  })

  await check('a later save writes only the list and the older fields that follow from it', async () => {
    const items = storedItems()
    const res = await save({ [KEY]: savedFrom(1, [...items, page('d', 'leangnew', { name: 'New shop' })]) })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(writes, [KEY], 'a third Facebook page changes no older field')
    assert.ok(reads <= 4, `${reads} reads`)
    assert.equal(JSON.parse(stored(KEY)).rev, 2)
    const swapped = storedItems()
    await save({ [KEY]: savedFrom(2, [swapped[1], swapped[0], ...swapped.slice(2)]) })
    assert.deepEqual([...writes].sort(), ['customer_portal_facebook', 'customer_portal_facebook_label', KEY], 'another first account does')
    assert.equal(stored('customer_portal_facebook_label'), 'Wholesale')
  })

  await check('sending the stored list again changes nothing', async () => {
    const before = stored(KEY)
    const same = await save({ [KEY]: before })
    assert.deepEqual([same.status, same.body.keys, writes], [200, [], []])
    const respelled = await save({ [KEY]: list(99, storedItems()) })
    assert.deepEqual([respelled.status, respelled.body.keys, stored(KEY)], [200, [], before])
  })

  await check('a list edited from an older copy is refused and the newer account stays; the stored list comes back with the answer', async () => {
    const before = stored(KEY)
    const { rev, items } = JSON.parse(before)
    assert.equal((await save({ [KEY]: savedFrom(rev + 1, items.slice(0, 1)) })).status, 409, 'nor one from a number that does not exist')
    const res = await save({ [KEY]: savedFrom(rev - 1, items.slice(0, 1)) })
    assert.equal(res.status, 409)
    assert.equal(res.body.code, 'social_accounts_changed')
    assert.equal(res.body.conflict, true)
    assert.equal(res.body.currentSettings[KEY], before)
    assert.equal(stored(KEY), before)
  })

  await check('two people saving at the same moment: the second is refused, not written over the first', async () => {
    const { rev, items } = JSON.parse(stored(KEY))
    const theirs = list(rev + 1, [...items, page('theirs', 'leangtheirs')])
    beforeBatch = () => seed(KEY, theirs)
    const res = await save({ [KEY]: savedFrom(rev, [...items, page('mine', 'leangmine')]), customer_portal_intro: 'Written together' })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(res.body.code, 'social_accounts_changed')
    assert.equal(res.body.entity, 'settings', 'else the app opens its window "Item changed elsewhere", whose button reloads the page and drops the edits')
    assert.equal(res.body.currentSettings[KEY], theirs)
    assert.equal(stored(KEY), theirs)
    assert.notEqual(stored('customer_portal_intro'), 'Written together', 'all or nothing')
    assert.equal(base.prepare('SELECT COUNT(*) AS n FROM sale_mutation_guards').get({}).n, 0, 'nothing is left behind')
  })

  await check('two people making the first list at the same moment: same rule', async () => {
    reset()
    const theirs = list(1, [page('theirs', 'https://www.facebook.com/leangtheirs')])
    beforeBatch = () => seed(KEY, theirs)
    const res = await save({ [KEY]: savedFrom(0, [page('mine', 'leangmine')]) })
    assert.deepEqual([res.status, res.body.code, stored(KEY)], [409, 'social_accounts_changed', theirs])
  })

  await check('a bad account refuses the save and names its place and reason', async () => {
    const before = stored(KEY)
    const { rev, items } = JSON.parse(before)
    const res = await save({ [KEY]: savedFrom(rev, [...items, page('x', 'https://t.me/leang')]) })
    assert.deepEqual([res.status, res.body.code, res.body.problem, res.body.position], [400, 'invalid_social_account', 'link_app', items.length])
    assert.match(res.body.error, /^Account 2 \(Facebook\): /)
    for (const sent of ['', 'null', '[]', '{"rev":1}', 5, null, { rev, items }]) {
      const bad = await save({ [KEY]: sent })
      assert.equal(bad.status, 400, JSON.stringify(sent))
      assert.equal(bad.body.problem, 'shape')
    }
    assert.equal(stored(KEY), before)
  })

  await check('a page from before the list: its other changes are saved, a change to one account is refused with a sentence in both languages', async () => {
    const before = stored(KEY)
    const first = stored('customer_portal_facebook') ?? ''
    await save({ [KEY]: savedFrom(JSON.parse(before).rev, [page('theirs', 'https://www.facebook.com/leangtheirs', { name: 'Theirs' })]) })
    const other = await save({ customer_portal_facebook: stored('customer_portal_facebook'), customer_portal_show_facebook: 'true', customer_portal_intro: 'From an old page' })
    assert.equal(other.status, 200, JSON.stringify(other.body))
    assert.equal(stored('customer_portal_intro'), 'From an old page')
    const kept = stored(KEY)
    const res = await save({ customer_portal_facebook: 'https://facebook.com/typed', customer_portal_intro: 'Again' })
    assert.deepEqual([res.status, res.body.code], [400, 'social_accounts_need_refresh'])
    assert.match(res.body.error, /Refresh the page/)
    assert.match(res.body.error, /[\u1780-\u17FF]/)
    assert.deepEqual([stored(KEY), stored('customer_portal_intro')], [kept, 'From an old page'])
    assert.notEqual(stored('customer_portal_facebook'), first, 'control: the older field follows the list')
  })

  await check('older fields the page did not name do not make a conflict of their own', async () => {
    const { rev, items } = JSON.parse(stored(KEY))
    base.prepare("UPDATE settings SET updated_at = '2026-01-01 10:00:00' WHERE key = @key").run({ key: KEY })
    base.prepare("UPDATE settings SET updated_at = '2026-01-05 10:00:00' WHERE key LIKE 'customer_portal_show_%'").run({})
    const res = await save({ [KEY]: savedFrom(rev, [...items, page('later', 'leanglater')]), expectedUpdatedAt: '2026-01-01 10:00:00' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
  })

  await check('rights: the website right saves the list; the FAQ right alone, or no right, does not', async () => {
    const before = stored(KEY)
    const { rev, items } = JSON.parse(before)
    const changed = { [KEY]: savedFrom(rev, items.slice(0, 1)) }
    assert.equal((await save(changed, FAQ_ONLY)).status, 403)
    assert.equal((await save(changed, { ...FAQ_ONLY, permissions: '{}' })).status, 403)
    assert.equal(stored(KEY), before)
    assert.equal((await save(changed, ADMIN)).status, 200)
  })

  const allRows = () => Object.fromEntries(base.prepare("SELECT key, value FROM settings WHERE key LIKE 'customer_portal_%' OR key LIKE 'business_%'").all({}).map((row) => [row.key, row.value]))
  const shownOnWebsite = () => {
    const config = portal.buildPublicPortalConfig(allRows(), { BUSINESS_OS_PUBLIC_URL: 'https://shop.example' })
    const built = website.buildPortalSocialFromConfig(config, 'en')
    return website.buildPortalContactEntries({ ...built, shopName: 'Leang Cosmetics', language: 'en' }).accounts.map((entry) => [entry.platform, entry.label])
  }

  await check('from the editor to the website: an older shop opens as a list, a second Facebook is added, and the website shows both', async () => {
    reset()
    seed('customer_portal_facebook', 'https://www.facebook.com/share/1EuXg47WiG')
    seed('customer_portal_telegram', 'https://t.me/leangshop')
    assert.deepEqual(shownOnWebsite(), [['facebook', 'Leang Cosmetics'], ['telegram', 'leangshop']])
    const opened = editor.editorAccounts(allRows())
    const added = editor.addAccount(opened.items, 'page', 'facebook', 'new1').map((item) => (item.id === 'new1' ? { ...item, name: 'Wholesale', link: 'm.facebook.com/leangwholesale?ref=x' } : item))
    const sent = editor.accountsSave({ [KEY]: JSON.stringify({ rev: opened.rev, items: added }) }, editor.openedAccounts(allRows(), allRows()))
    const res = await save(sent.values)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(shownOnWebsite(), [['facebook', 'Leang Cosmetics'], ['facebook', 'Wholesale'], ['telegram', 'leangshop']])
    const next = editor.accountsAfterSave(sent.list, {}, 'x', { [KEY]: 'x' })
    assert.equal(next.staff[KEY], stored(KEY), 'the editor holds what the server stored, without reading it again')
    const again = editor.accountsSave(next.staff, editor.openedAccounts(next.staff, next.staff))
    assert.deepEqual([(await save(again.values)).body.keys, writes], [[], []], 'saving it again writes nothing')
    assert.equal(editor.accountsAfterSave(again.list, next.staff, 'x', { [KEY]: 'x' }).staff[KEY], stored(KEY), 'and the editor keeps the stored number')
  })

  await check('from the editor to the website: two devices add an account each; the second is asked to look, and both are shown', async () => {
    const staff = allRows()
    const opened = editor.openedAccounts(staff, staff)
    const adding = (id, link) => {
      const { rev, items } = editor.editorAccounts(staff)
      return { [KEY]: JSON.stringify({ rev, items: [...items, page(id, link)] }) }
    }
    assert.equal((await save(editor.accountsSave(adding('first', 'leangfirst'), opened).values)).status, 200)
    const mine = adding('second', 'leangsecond')
    const refusal = await save(editor.accountsSave(mine, opened).values)
    assert.deepEqual([refusal.status, refusal.body.code], [409, editor.SOCIAL_ACCOUNTS_CHANGED])
    const joined = editor.joinStoredAccounts(opened, mine, { ...staff, ...refusal.body.currentSettings })
    assert.equal((await save(editor.accountsSave(joined.draft, joined.opened).values)).status, 200)
    assert.deepEqual(shownOnWebsite().filter(([app]) => app === 'facebook').map(([, name]) => name), ['Leang Cosmetics', 'Wholesale', 'leangfirst', 'leangsecond'])
  })

  await check('a release taken back for a while: the older server stores what the page sends, and a tab from before still cannot overwrite it', async () => {
    const tab = allRows()
    const { rev, items } = editor.editorAccounts(tab)
    const opened = editor.openedAccounts(tab, tab)
    const saved = editor.accountsSave({ [KEY]: JSON.stringify({ rev, items: [...items, page('meanwhile', 'leangmeanwhile')] }) }, opened)
    // The older server has no rule for the list: every row it is sent is stored as it is.
    for (const [key, value] of Object.entries(saved.values)) seed(key, value)
    const stale = editor.accountsSave({ [KEY]: JSON.stringify({ rev, items: items.slice(1) }) }, opened)
    assert.deepEqual([(await save(stale.values)).status, storedItems().length], [409, items.length + 1])
    seed('customer_portal_show_telegram', 'false')
    assert.equal(shownOnWebsite().some(([app]) => app === 'telegram'), false, 'an app switched off in the older editor stays off')
    assert.equal(editor.editorAccounts({ ...allRows(), [KEY]: editor.loadedAccountsText(allRows()) }).items.find((item) => item.app === 'telegram').hidden, true, 'and the editor shows it as hidden')
  })

  /** The editor with the stored rows in it, as after a load; `edit` changes the accounts; the answer is what the route says to its save. */
  const openEditor = () => {
    const staff = allRows()
    const draft = { ...staff, [KEY]: editor.loadedAccountsText(staff) }
    return { staff, draft, opened: editor.openedAccounts(draft, staff) }
  }
  const saveEdited = ({ draft, opened }, edit) => {
    const { rev, items } = editor.editorAccounts(draft)
    const next = { ...draft, [KEY]: JSON.stringify({ rev, items: edit(items) }) }
    return save(editor.accountsSave(next, opened).values).then((res) => ({ ...res, draft: next }))
  }
  const names = () => shownOnWebsite().filter(([app]) => app === 'facebook').map(([, name]) => name)
  const show = (id) => (items) => items.map(({ hidden, ...item }) => (item.id === id ? item : { ...item, ...(hidden ? { hidden } : {}) }))

  await check('an app switched off in the older version is shown again, and a link it put back is removed again, by one save', async () => {
    reset()
    assert.equal((await saveEdited(openEditor(), () => [page('main', 'leang', { name: 'Main' })])).status, 200)
    seed('customer_portal_show_facebook', 'false')
    assert.deepEqual(names(), [])
    const shown = await saveEdited(openEditor(), show('main'))
    assert.deepEqual([shown.status, names()], [200, ['Main']], JSON.stringify(shown.body))
    assert.equal(stored('customer_portal_show_facebook'), 'true')

    for (const [key, value] of [['customer_portal_telegram', 'https://t.me/leangold'], ['customer_portal_show_telegram', 'true']]) seed(key, value)
    assert.equal(shownOnWebsite().some(([app]) => app === 'telegram'), true, 'fixture: the older version put it back')
    const removed = await saveEdited(openEditor(), (items) => items.filter((item) => item.app !== 'telegram'))
    assert.deepEqual([removed.status, shownOnWebsite().some(([app]) => app === 'telegram')], [200, false], JSON.stringify(removed.body))
  })

  await check('an account an older page saves while the first list is being made is not lost', async () => {
    reset()
    seed('customer_portal_facebook', 'https://www.facebook.com/leangold')
    const mine = openEditor()
    assert.equal((await save({ customer_portal_facebook: 'https://www.facebook.com/leangnew' })).status, 200, 'the older page: one account per app')
    const refused = await saveEdited(mine, (items) => [...items, page('mine', 'leangmine')])
    assert.deepEqual([refused.status, refused.body.code], [409, 'social_accounts_changed'])
    const joined = editor.joinStoredAccounts(mine.opened, refused.draft, { ...mine.staff, ...refused.body.currentSettings })
    assert.equal((await save(editor.accountsSave({ ...refused.draft, ...joined.draft }, joined.opened).values)).status, 200)
    assert.deepEqual(names(), ['leangnew', 'leangmine'])
  })

  await check('an edit made in the older version is not written over by a tab opened before it', async () => {
    reset()
    await saveEdited(openEditor(), () => [page('main', 'leang', { name: 'Main' }), page('two', 'leangtwo', { name: 'Two' })])
    const tab = openEditor()
    seed('customer_portal_facebook_label', 'Renamed there')
    const refused = await saveEdited(tab, (items) => [...items, page('mine', 'leangmine', { name: 'Mine' })])
    assert.equal(refused.status, 409)
    const joined = editor.joinStoredAccounts(tab.opened, refused.draft, { ...tab.staff, ...refused.body.currentSettings })
    assert.equal((await save(editor.accountsSave({ ...refused.draft, ...joined.draft }, joined.opened).values)).status, 200)
    assert.deepEqual(names(), ['Renamed there', 'Two', 'Mine'])
  })

  await check('the answer to a save was lost: what is undone after it stays undone', async () => {
    reset()
    const tab = openEditor()
    const landed = await saveEdited(tab, () => [page('main', 'leang', { name: 'Typed' }), page('extra', 'leangextra')])
    assert.equal(landed.status, 200)
    const sent = editor.editorAccounts(landed.draft).items
    const undone = { ...landed.draft, [KEY]: JSON.stringify({ rev: 0, items: [page('main', 'https://www.facebook.com/leang')] }) }
    const refused = await save(editor.accountsSave(undone, tab.opened).values)
    assert.equal(refused.status, 409)
    const joined = editor.joinStoredAccounts(tab.opened, undone, { ...tab.staff, ...refused.body.currentSettings }, editor.accountsSave(landed.draft, tab.opened).list.items)
    assert.deepEqual(editor.editorAccounts(joined.draft).items.map((item) => [item.id, item.name]), [['main', '']], JSON.stringify(sent))
  })

  await check('an older tab changes one field at the moment the first list is saved: the list is refused, the change stays', async () => {
    reset()
    seed('customer_portal_facebook', 'https://www.facebook.com/leang')
    beforeBatch = () => seed('customer_portal_facebook', 'https://www.facebook.com/leangnew')
    const res = await save({ [KEY]: savedFrom(0, [page('mine', 'leang'), page('second', 'leangtwo')]) })
    assert.deepEqual([res.status, res.body.code, stored(KEY)], [409, 'social_accounts_changed', undefined])
    assert.deepEqual([stored('customer_portal_facebook'), res.body.currentSettings.customer_portal_facebook], ['https://www.facebook.com/leangnew', 'https://www.facebook.com/leangnew'])
  })

  await check('two tabs stored different lists under one number on the older server: the next save from the other tab is refused', async () => {
    reset()
    const { oldFieldsOf } = load('lib/portalSocialAccounts.ts')
    const mine = [page('main', 'https://www.facebook.com/leang')]
    const theirs = [...mine, { ...page('tiktok', 'https://www.tiktok.com/@leang'), app: 'tiktok' }]
    for (const [key, value] of Object.entries(oldFieldsOf(theirs))) seed(key, value)
    const from = editor.openedAccounts({}, { ...oldFieldsOf(mine), [KEY]: list(5, mine) }).from
    seed(KEY, list(5, theirs))
    const res = await save({ [KEY]: JSON.stringify({ rev: 6, from, items: [...mine, page('more', 'leangmore')] }) })
    assert.deepEqual([res.status, res.body.code, storedItems().length], [409, 'social_accounts_changed', 2], 'the TikTok account is in none of the older fields')
  })

  await check('the payment method list keeps its own guard', async () => {
    seed('pos_payment_methods', JSON.stringify(['Cash']))
    beforeBatch = () => seed('pos_payment_methods', JSON.stringify(['Cash', 'ABA']))
    const res = await save({ pos_payment_methods: JSON.stringify(['Cash', 'Wing']) }, ADMIN)
    assert.deepEqual([res.status, res.body.code], [409, 'write_conflict'])
    assert.equal(stored('pos_payment_methods'), JSON.stringify(['Cash', 'ABA']))
  })

  console.log(`\n${passed} passed, ${failures.length} failed`)
  if (failures.length) process.exit(1)
}

main().catch((error) => { console.error(error); process.exit(1) })
