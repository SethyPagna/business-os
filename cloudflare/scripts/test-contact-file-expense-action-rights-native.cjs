'use strict'
// Contacts, Files and Expenses: every write address asks for the right of its own action, not only for the section, and staff
// names in Files answer to the administrator alone. Real Worker under Miniflare.
//
// Each write address of the four route files has a row in WRITES with the actions it needs. Refused (403, nothing written): an
// account that may only look, and, for each named action, an account that has everything except that one. Let in: an account
// with the actions. A new write address without a row turns the first check red.
//
// MUTANT=<reset|upload|names|list|fields|directory|cache|delete-reads-edit>, or several with commas, compiles these defects into the bundle; the
// matching checks must go red.
// Run (from cloudflare/): node scripts/test-contact-file-expense-action-rights-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { bootWorld, createReporter } = require('./harness/real_worker_world.cjs')

const SRC = path.join(__dirname, '..', 'src', 'routes')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const off = (section, actions) => Object.fromEntries([[section, true], ...actions.map((action) => [`${section}:${action}`, false])])

const MUTANTS = {
  reset: ['routes/contacts.ts', "if (getActionTier(user, 'contacts', 'edit') !== 'full') {\n        return c.json({ error: 'Resetting", "if (getPermissionTier(user, 'contacts') !== 'full') {\n        return c.json({ error: 'Resetting"],
  upload: ['routes/files.ts', "return getActionTier(user, 'products', 'image') !== 'none' ||", "return getPermissionTier(user, 'products') !== 'none' ||"],
  names: ['routes/files.ts', "avatars: maySeeStaffNames(c.get('user')) ? avatars :", 'avatars: true ? avatars :'],
  list: ['routes/files.ts', 'return maySeeStaffNames(user) ? asset :', 'return true ? asset :'],
  fields: ['routes/contacts.ts', "return String(c.req.query().fields || '')", "return String(c.req.query('fields') || '')"],
  directory: ['routes/contacts.ts', "\\/?$/.test(c.req.path) && requestedFields(c) === 'names'\n}", "\\/?$/.test(c.req.path) && c.req.query('fields') === 'names'\n}"],
  cache: ['routes/contacts.ts', "cacheIdentity(c, { scope: 'names' })", 'cacheIdentity(c)'],
  'delete-reads-edit': ['routes/fees.ts', "if (getActionTier(user, 'fees', 'delete') === 'none')", "if (getActionTier(user, 'fees', 'edit') === 'none')"],
}
const mutants = (process.env.MUTANT || '').split(',').filter(Boolean).map((name) => {
  if (!MUTANTS[name]) throw new Error(`MUTANT ${name}: unknown`)
  return [name, ...MUTANTS[name]]
})
const transformSources = mutants.length ? (file, source) => mutants.filter((mutant) => mutant[1] === file).reduce((text, [name, , from, to]) => {
  if (text.split(from).length !== 2) throw new Error(`MUTANT ${name}: the line moved`)
  return text.replace(from, () => to)
}, source.replaceAll('\r\n', '\n')) : undefined

// [method, address in the source, address to call, body, the actions it needs ('admin' = the administrator only, 'library' = Full Library)]
// :id is 701 (a record that is there) when a refusal is tested and 999999 when the right is: with the right the answer is then 400
// or 404, never 403.
const contactWrites = (kind) => [
  ['POST', '${config.path}/duplicates/dismiss', `/api/${kind}/duplicates/dismiss`, { type: 'name', value: 'x' }, ['contacts:resolve_conflicts']],
  ['POST', '${config.path}/duplicates/undismiss', `/api/${kind}/duplicates/undismiss`, { type: 'name', value: 'x' }, ['contacts:resolve_conflicts']],
  ['POST', '${config.path}/merge', `/api/${kind}/merge`, {}, ['contacts:merge', 'contacts:bulk', 'contacts:resolve_conflicts']],
  ['POST', 'config.path', `/api/${kind}`, {}, ['contacts:add']],
  ['PUT', '${config.path}/:id', `/api/${kind}/:id`, { name: 'Changed', __rename_cascade: 'record_only' }, ['contacts:edit']],
  ['DELETE', '${config.path}/:id', `/api/${kind}/:id`, { reason: 'test' }, ['contacts:delete']],
  ['POST', '${config.path}/bulk-delete-jobs', `/api/${kind}/bulk-delete-jobs`, { ids: [], reason: 'test' }, ['contacts:bulk', 'contacts:bulk_delete', 'contacts:delete']],
  ['POST', '${config.path}/bulk-delete-jobs/:id/cancel', `/api/${kind}/bulk-delete-jobs/:id/cancel`, {}, ['contacts:bulk', 'contacts:bulk_delete', 'contacts:delete']],
]
const RELINK = ['contacts:resolve_conflicts', 'sales:customer', 'sales:customer_reassign']
const WRITES = {
  'contacts.ts': [
    ...['customers', 'suppliers', 'delivery-contacts'].flatMap(contactWrites),
    ['POST', '${config.path}/:id/portal-reset', '/api/customers/:id/portal-reset', {}, ['contacts:edit']],
    ['POST', '/customers/link-conflicts/relink', '/api/customers/link-conflicts/relink', {}, RELINK],
    ['POST', '/customers/link-conflicts/resolve-missing', '/api/customers/link-conflicts/resolve-missing', {}, RELINK],
    ['POST', '/customers/link-conflicts/dismiss', '/api/customers/link-conflicts/dismiss', {}, ['contacts:resolve_conflicts']],
    ['POST', '/customers/link-conflicts/undismiss', '/api/customers/link-conflicts/undismiss', {}, ['contacts:resolve_conflicts']],
    ['POST', '/customers/gender-restoration/${operation}', '/api/customers/gender-restoration/preview', {}, 'admin'],
    ['POST', '/customers/gender-restoration/${operation}', '/api/customers/gender-restoration/apply', {}, 'admin'],
    ['POST', '/customers/:id/points', '/api/customers/:id/points', { points: 5 }, 'admin'],
    ['POST', '/suppliers/attribute-lots', '/api/suppliers/attribute-lots', {}, ['products:edit', 'products:supplier', 'product_supplier_view']],
  ],
  'files.ts': [
    ['POST', '/upload', '/api/files/upload', 'form', ['products:image']],
    ['POST', '/:id/rewire', '/api/files/:id/rewire', { to_file_id: 702 }, 'library'],
    ['PATCH', '/:id', '/api/files/:id', { original_name: 'x.png' }, 'library'],
    ['DELETE', '/:id', '/api/files/:id', {}, 'library'],
  ],
  'fees.ts': [
    ['POST', '/', '/api/fees', {}, ['fees:add']],
    ['PUT', '/:id', '/api/fees/:id', { label: 'Changed' }, ['fees:edit']],
    ['DELETE', '/:id', '/api/fees/:id', {}, ['fees:delete']],
  ],
  'feesCatalog.ts': [
    ['POST', '/types', '/api/fees/types', { name: 'New type' }],
    ['POST', '/types/rename', '/api/fees/types/rename', {}],
    ['POST', '/types/${action}', '/api/fees/types/archive', {}],
    ['POST', '/types/${action}', '/api/fees/types/restore', {}],
    ['POST', '/labels', '/api/fees/labels', { label: 'New label' }],
    ['POST', '/labels/replace', '/api/fees/labels/replace', {}],
    ['POST', '/labels/classify', '/api/fees/labels/classify', {}],
    ['POST', '/labels/${action}', '/api/fees/labels/archive', {}],
    ['POST', '/labels/${action}', '/api/fees/labels/restore', {}],
  ].map((row) => [...row, ['fees:edit']]),
}
const ROWS = Object.values(WRITES).flat()
const EVERYTHING = { contacts: true, contacts_suppliers: true, products: true, product_supplier_view: true, fees: true, sales: true }
const ACTIONS = [...new Set(ROWS.flatMap((row) => (Array.isArray(row[4]) ? row[4] : [])))]
const without = (action) => `no_${action.replace(':', '_')}`

async function main() {
  const world = await bootWorld({ adminPassword: randomBytes(12).toString('base64url'), transformSources })
  const { check, finish } = createReporter()
  const upload = async (as, name = 'picture.png') => {
    const boundary = `b${randomBytes(8).toString('hex')}`
    const head = `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\ncontent-type: image/png\r\n\r\n`
    const response = await world.mf.dispatchFetch('http://localhost/api/files/upload', {
      method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie: `bos_session=${world.tokens[as]}` },
      body: Buffer.concat([Buffer.from(head), PNG, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    })
    return { status: response.status, json: await response.json().catch(() => null) }
  }
  const call = ([method, , url, body], as, id) => (body === 'form' ? upload(as) : world.api(method, url.replace(':id', String(id)), body, { as }))
  const count = async (table) => (await world.first(`SELECT COUNT(*) AS n FROM ${table}`)).n

  try {
    await world.account('looker', { roleCode: 'looks_only', permissions: {
      ...off('contacts', ['add', 'edit', 'delete', 'merge', 'bulk', 'bulk_delete', 'import', 'export', 'resolve_conflicts', 'points']), contacts_suppliers: true,
      ...off('products', ['add', 'edit', 'delete', 'image', 'variant', 'merge_duplicates', 'bulk']), ...off('fees', ['add', 'edit', 'delete', 'export']),
      ...off('sales', ['customer', 'customer_reassign']),
    } })
    await world.account('worker', { roleCode: 'does_all', permissions: { ...EVERYTHING, library: true } })
    for (const action of ACTIONS) await world.account(without(action), { roleCode: `all_but_${without(action)}`, permissions: { ...EVERYTHING, [action]: false } })
    await world.run("INSERT INTO customers(id,name,phone,membership_number) VALUES (701,'Dara','+85512000701','M7-0701')")
    await world.run("INSERT INTO suppliers(id,name,phone) VALUES (701,'Kim Heng','+85512000711')")
    await world.run("INSERT INTO delivery_contacts(id,name,phone) VALUES (701,'Rith','+85512000721')")
    await world.run("INSERT INTO fees(id,fee_type,label,amount_usd,amount_khr,fee_date) VALUES (701,'expense','Rent',5,0,'2026-12-01')")
    await world.run("INSERT INTO portal_accounts(id,contact_id,name,phone,password_hash,membership_id) VALUES (1,701,'Dara','+85512000701','kept','M7-0701')")
    for (const [id, name] of [[701, 'one.png'], [702, 'two.png']]) await world.run("INSERT INTO file_assets(id,public_path,original_name,stored_name,media_type) VALUES (?,?,?,?,'image')", id, `/uploads/${name}`, name, name)
    await world.account('approval', { roleCode: 'needs_approval', permissions: { contacts: 'review', contacts_suppliers: true, products: 'review' } })
    await world.account('noedit', { roleCode: 'all_but_edit', permissions: off('contacts', ['edit']) })
    await world.account('pictures', { roleCode: 'pictures_only', permissions: { products_image_only: true } })
    await world.account('editor', { roleCode: 'products_no_picture', permissions: off('products', ['image']) })
    await world.account('library', { roleCode: 'library_only', permissions: { library: true } })
    await world.account('noview', { roleCode: 'contacts_no_directory', permissions: { ...off('contacts', ['view', 'add', 'edit']), contacts_suppliers: true } })
    await world.account('usersright', { roleCode: 'users_section', permissions: { users: true } })
    await world.account('nothing', { roleCode: 'no_rights', permissions: {} })

    await check('every write address of the four files has a row here', async (t) => {
      for (const [file, rows] of Object.entries(WRITES)) {
        const source = fs.readFileSync(path.join(SRC, file), 'utf8')
        const found = [...source.matchAll(/\bapp\.(post|put|patch|delete)\((?:(['"`])(.+?)\2|(config\.path)\b)/g)].map((m) => `${m[1].toUpperCase()} ${m[3] || m[4]}`)
        t.eq(`${file}: every way of adding an address was understood`, (source.match(/\bapp\s*\.\s*(post|put|patch|delete|on|all|route|mount)\b|new Hono\b/g) || []).length, found.length + 1)
        const listed = new Set(rows.map((row) => `${row[0]} ${row[1]}`))
        for (const address of new Set(found)) t.ok(`${file}: ${address} has no row`, listed.has(address))
        for (const address of listed) t.ok(`${file}: ${address} is gone from the source`, found.includes(address))
      }
    })

    const TABLES = ['customers', 'suppliers', 'delivery_contacts', 'fees', 'fee_types', 'fee_labels', 'file_assets', 'contact_duplicate_dismissals', 'audit_logs', 'pending_actions', 'portal_accounts']
    const everyRow = async () => JSON.stringify(await Promise.all(TABLES.map((table) => world.query(`SELECT * FROM ${table} ORDER BY rowid`))))
    await check('looking is not writing: every write to a record that is there is refused, and no row changes', async (t) => {
      const before = await everyRow()
      for (const row of ROWS) for (const as of ['looker', 'nothing']) t.eq(`${as}: ${row[0]} ${row[2]}`, (await call(row, as, 701)).status, 403)
      t.ok('every row is as it was', (await everyRow()) === before)
    })

    await check('each write asks for its own action: one right taken away is enough to be refused', async (t) => {
      const before = await everyRow()
      for (const row of ROWS) {
        if (!Array.isArray(row[4])) { t.eq(`every right but the one it needs: ${row[0]} ${row[2]}`, (await call(row, without(ACTIONS[0]), 701)).status, 403); continue }
        if (row[4].some((action) => /^contacts:(delete|merge|bulk_delete|resolve_conflicts)$/.test(action))) t.eq(`needs approval: ${row[0]} ${row[2]}`, (await call(row, 'approval', 701)).status, 403)
        for (const action of row[4]) t.eq(`without ${action}: ${row[0]} ${row[2]}`, (await call(row, without(action), 701)).status, 403)
      }
      t.ok('every row is as it was', (await everyRow()) === before)
    })

    await check('the right is enough: the same addresses let the account in', async (t) => {
      for (const row of ROWS) {
        const answer = await call(row, row[4] === 'admin' ? 'admin' : 'worker', 999999)
        t.ok(`${row[0]} ${row[2]} answered ${answer.status}`, answer.status !== 403 && answer.status !== 401 && answer.status < 500, answer.json)
      }
    })

    await check('the small lists for the till and for supplier names give nothing more, however the address is written', async (t) => {
      await world.account('till', { roleCode: 'till_only', permissions: { pos: true } })
      await world.account('namesonly', { roleCode: 'contacts_no_suppliers', permissions: { contacts: true } })
      const picker = await world.api('GET', '/api/customers?fields=sales_picker', undefined, { as: 'till' })
      t.eq('the till finds a customer', [picker.status, picker.json.items.some((item) => item.name === 'Dara')], [200, true])
      const names = await world.api('GET', '/api/suppliers?fields=names', undefined, { as: 'namesonly' })
      t.eq('supplier names', [names.status, /85512000711/.test(names.text)], [200, false])
      // An encoded parameter name is refused for everybody (lib/plainQueryNames.ts), before any right is asked.
      const refusal = (query) => (query.includes('%') ? 400 : 403)
      for (const query of ['', '?fields=', '?fields=picker', '?%66ields=x&fields=sales_picker', '?fields=x&fields=sales_picker', '?fields=all&%66ields=sales_picker', '?fields%5B%5D=sales_picker']) {
        const answer = await world.api('GET', `/api/customers${query}`, undefined, { as: 'till' })
        t.eq(`till: customers${query}`, [answer.status, /Dara/.test(answer.text)], [refusal(query), false])
      }
      for (const query of ['', '?fields=', '?fields=picker', '?%66ields=x&fields=names', '?fields=x&fields=names', '?fields=all&%66ields=names']) {
        const answer = await world.api('GET', `/api/suppliers${query}`, undefined, { as: 'namesonly' })
        t.eq(`no suppliers right: suppliers${query}`, [answer.status, /Kim Heng/.test(answer.text)], [refusal(query), false])
        const hidden = await world.api('GET', `/api/suppliers${query}`, undefined, { as: 'noview' })
        t.eq(`no directory: suppliers${query}`, [hidden.status, /Kim Heng/.test(hidden.text)], [refusal(query), false])
      }
      // Twice: the first answer is stored in the background, the second gives it time to be there.
      await world.api('GET', '/api/suppliers?fields=x&fields=names')
      const full = await world.api('GET', '/api/suppliers?fields=x&fields=names')
      t.eq('the administrator reads the full list', [full.status, /85512000711/.test(full.text)], [200, true])
      const next = await world.api('GET', '/api/suppliers?fields=names&fields=x', undefined, { as: 'namesonly' })
      t.eq('the name list asked right after it holds names only', [next.status, Object.keys(next.json[0]).sort(), /85512000711/.test(next.text)], [200, ['id', 'name'], false])
    })

    await check('a new shop password for a customer needs the right to edit customers', async (t) => {
      const stored = async () => (await world.first('SELECT password_hash AS h FROM portal_accounts WHERE id = 1')).h
      for (const as of ['looker', 'noedit', 'approval', 'nothing']) {
        const answer = await world.api('POST', '/api/customers/701/portal-reset', {}, { as })
        t.eq(`${as}: refused`, answer.status, 403)
        t.ok(`${as}: no password in the answer`, !/temporaryPassword/.test(answer.text))
      }
      t.eq('the password is the old one', await stored(), 'kept')
      t.eq('nothing in the history', (await world.first("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'portal_reset'")).n, 0)
      for (const as of ['worker', 'admin']) {
        const was = await stored()
        const answer = await world.api('POST', '/api/customers/701/portal-reset', {}, { as })
        t.eq(`${as}: allowed`, [answer.status, answer.json?.temporaryPassword?.length], [200, 10])
        t.ok(`${as}: the password changed`, (await stored()) !== was)
      }
    })

    await check('adding a picture needs the picture right of Products, or the Library', async (t) => {
      const before = await count('file_assets')
      for (const as of ['looker', 'editor', 'nothing']) t.eq(`${as}: refused`, (await upload(as)).status, 403)
      t.eq('no file was kept', await count('file_assets'), before)
      for (const as of ['worker', 'approval', 'pictures', 'library', 'admin']) {
        const answer = await upload(as, `${as}.png`)
        t.eq(`${as}: allowed`, [answer.status, answer.json?.original_name], [200, `${as}.png`])
      }
      t.eq('five files more', await count('file_assets'), before + 5)
    })

    await check('whose avatar a picture is, and who added it, stays with the administrator; the count is the same for all', async (t) => {
      await world.run("INSERT INTO file_assets(id,public_path,original_name,stored_name,media_type,created_by_id,created_by_name) VALUES (900,'/uploads/a.png','a.png','a.png','image',?,'Sokha Uploader')", world.adminId)
      await world.run("UPDATE users SET avatar_path = '/uploads/a.png', name = 'Bopha Avatar' WHERE username IN ('noedit','editor')")
      const row = async (as) => (await world.api('GET', '/api/files?search=a.png&pageSize=100', undefined, { as })).json.items.find((item) => item.id === 900)
      for (const as of ['nothing', 'looker', 'worker', 'library', 'usersright']) {
        const usage = await world.api('GET', '/api/files/900/usage', undefined, { as }), mayAsk = !['nothing', 'usersright'].includes(as)
        t.eq(`${as}: status`, usage.status, mayAsk ? 200 : 403)
        t.eq(`${as}: two nameless entries, or none`, usage.json.avatars, mayAsk ? [{ id: -1, name: '—', username: null }, { id: -2, name: '—', username: null }] : undefined)
        t.ok(`${as}: no staff name anywhere`, !/Bopha|noedit|editor/.test(usage.text))
        const item = await row(as)
        t.eq(`${as}: the list names nobody`, [item.created_by_id, item.created_by_name, item.usage.avatars, item.canDelete], [null, null, 2, false])
      }
      const usage = await world.api('GET', '/api/files/900/usage')
      t.eq('administrator: names', usage.json.avatars.map((entry) => [entry.name, entry.username]).sort(), [['Bopha Avatar', 'editor'], ['Bopha Avatar', 'noedit']])
      t.eq('administrator: who added it', (await row('admin')).created_by_name, 'Sokha Uploader')
      const renamed = await world.api('PATCH', '/api/files/900', { original_name: 'b.png' }, { as: 'library' })
      t.eq('a new name works and names nobody', [renamed.status, renamed.json.original_name, renamed.json.created_by_id, /Sokha/.test(renamed.text)], [200, 'b.png', null, false])
      const inUse = await world.api('DELETE', '/api/files/900', {}, { as: 'library' })
      t.eq('a file in use stays, and the answer names nobody', [inUse.status, /Sokha|Bopha|noedit|editor/.test(inUse.text)], [409, false])
      await world.run("INSERT INTO file_assets(id,public_path,original_name,stored_name,media_type,created_by_name) VALUES (901,'/uploads/z.png','z.png','z.png','image','Sokha Uploader')")
      await world.run('UPDATE file_assets SET created_by_id = ? WHERE id = 901', world.adminId)
      const deleted = await world.api('DELETE', '/api/files/901', {}, { as: 'library' })
      t.eq('a deleted file names nobody', [deleted.status, deleted.json.original_name, deleted.json.created_by_id, /Sokha/.test(deleted.text)], [200, 'z.png', null, false])
      t.eq('the stored row keeps who added it', (await world.first('SELECT created_by_name AS n FROM file_assets WHERE id = 900')).n, 'Sokha Uploader')
    })
  } finally {
    finish('Contacts, Files and Expenses: the right of each action')
    await world.dispose()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
