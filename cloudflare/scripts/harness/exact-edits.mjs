// Random walks of product edits on the shop of harness/exact-shop.cjs. People open a form early and save it late, change several products at once, change the whole
// catalogue, sell and receive in between, wait for an approval, and undo or redo any earlier action in any order. The page's own helper file builds and restores; the
// real routes answer. After every step each product must hold what the people chose last. Synthetic data only.
import { createRequire, registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.includes('/frontend/src/')) for (const tail of ['', '.ts', '.tsx', '/index.ts']) {
    const url = new URL(specifier + tail, context.parentURL)
    if (/\.tsx?$/.test(url.pathname) && existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true, format: 'module-typescript' }
  }
  return next(specifier, context)
} })
const page = await import(new URL('../../../frontend/src/components/products/helpers/productWriteHelpers.ts', import.meta.url))
const need = createRequire(import.meta.url)
const { createExactShop, SHOP } = need('./exact-shop.cjs')
const { random, makeConditions } = need('./exact-walk.cjs')

const IDS = [101, 102, 103, 104]
const JUDGED = ['name', 'category', 'brand', 'unit', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr', 'cost_price_usd', 'low_stock_threshold', 'discount_enabled', 'discount_percent', 'expiry_date', 'expiry_alert_days', 'supplier']
// Figures the server works out from a judged one: taken as they stand after each accepted step.
const DERIVED = ['cost_price_khr', 'purchase_price_usd', 'purchase_price_khr']
// One price in two currencies, and one discount, stay or go back as a whole.
const GROUPS = [['selling_price_usd', 'selling_price_khr'], ['wholesale_price_usd', 'wholesale_price_khr'], ['discount_enabled', 'discount_percent']]
const WEIGHTS = { open: 3, save: 6, bulk: 4, catalogue: 1, sell: 3, receive: 2, late: 9, ask: 2, approve: 2, two: 2 }
const RIGHTS = { pos: true, sales: true, inventory: true, products: true, product_cost_view: true, product_cost_edit: true, review: true }
const PEOPLE = ['admin', 'boss', 'noprice']

const plain = (value) => {
  if (value === undefined || value === null || value === '' || value === 0 || value === false) return ''
  return Number.isFinite(Number(value)) ? String(Math.round(Number(value) * 1e6) / 1e6) : String(value)
}
const same = (a, b) => plain(a) === plain(b)

class Broken extends Error { constructor(rule, text) { super(`${rule}: ${text}`); this.rule = rule } }
const fail = (rule, text) => { throw new Broken(rule, text) }

export const createEditShop = () => createExactShop({ accounts: {
  boss: { permissions: RIGHTS }, noprice: { permissions: { ...RIGHTS, 'products:price': false } }, junior: { permissions: { ...RIGHTS, products: 'review' } },
} })

/** What the form sends for a product opened as `row` with some fields typed over (the save of ProductForm.tsx). */
function formOf(row, typed) {
  const { sku: _sku, parent_id: _parent, is_group: _group, ...rest } = row
  const f = { ...rest, ...typed }, number = (value, empty = 0) => Number(value ?? empty)
  return {
    ...f, selling_price_usd: number(f.selling_price_usd), selling_price_khr: number(f.selling_price_khr), wholesale_price_usd: number(f.wholesale_price_usd), wholesale_price_khr: number(f.wholesale_price_khr),
    discount_enabled: f.discount_enabled ? 1 : 0, discount_type: f.discount_type === 'fixed' ? 'fixed' : 'percent', discount_percent: number(f.discount_percent), discount_amount_usd: number(f.discount_amount_usd),
    discount_amount_khr: number(f.discount_amount_khr), discount_label: String(f.discount_label || '').trim(), discount_badge_color: f.discount_badge_color || '#e11d48', discount_starts_at: f.discount_starts_at || null,
    discount_ends_at: f.discount_ends_at || null, cost_price_usd: f.cost_price_usd ?? null, cost_price_khr: f.cost_price_khr ?? null, stock_quantity: number(f.stock_quantity), low_stock_threshold: number(f.low_stock_threshold, 10),
    out_of_stock_threshold: number(f.out_of_stock_threshold), expiry_date: f.expiry_date || null, expiry_alert_days: number(f.expiry_alert_days, 30), image_gallery: Array.isArray(f.image_gallery) ? f.image_gallery : [], image_path: f.image_path || null,
  }
}

/** One walk of `length` steps. Returns null, or { rule, message, log }. `plant` breaks one road on purpose, for the controls of the test. */
export async function editWalk(shop, seed, length, { tally = new Map(), plant = '' } = {}) {
  const { world } = shop, r = random(seed), log = [], count = (what) => tally.set(what, (tally.get(what) ?? 0) + 1)
  const stored = (id) => world.row('SELECT * FROM products WHERE id=?', id)
  const send = async (as, method, url, body) => {
    const answer = await shop.call(method, url, body, { as })
    if (answer.status >= 500) fail('the server answers', `${method} ${url} ${answer.status} ${answer.text.slice(0, 300)}`)
    return answer
  }
  const list = async (as, ids) => {
    const answer = await send(as, 'GET', `/api/products/search?ids=${ids.join(',')}&page=1&pageSize=${ids.length}`)
    const items = Array.isArray(answer.json) ? answer.json : answer.json?.items ?? []
    if (items.length !== ids.length) fail('the list answers', `${ids}: ${answer.text.slice(0, 200)}`)
    return items
  }
  let outcome = null
  await world.run(async () => {
    shop.configure({ ...makeConditions(seed), points: false })
    shop.resetKeys()
    world.exec('UPDATE products SET wholesale_price_usd=0,wholesale_price_khr=0 WHERE wholesale_price_usd IS NULL') // as every page leaves it
    world.fresh()
    const now = new Map(IDS.map((id) => [id, stored(id)])), opened = [], history = [], waiting = []
    const derive = (id) => { const row = stored(id); for (const field of DERIVED) now.get(id)[field] = row[field] }
    const check = (what) => {
      for (const id of IDS) { const row = stored(id); for (const field of JUDGED) if (!same(row[field], now.get(id)[field])) fail('a product holds what the people chose', `${what}: product ${id} ${field} is ${row[field]}, it should be ${now.get(id)[field]}`) }
    }
    const settle = (id, change) => { for (const [field, value] of Object.entries(change)) if (JUDGED.includes(field)) now.get(id)[field] = value; derive(id) }
    const typed = (row, as) => {
      const out = {}, words = ['category', 'unit', 'text', 'low'], kinds = as === 'noprice' ? words : [...words, 'price', 'price', 'wholesale', 'cost', 'discount', 'expiry', 'brand']
      for (const kind of new Set([r.pick(kinds), r.pick(kinds)])) {
        if (kind === 'category') out.category = r.pick(['Skin', 'Gift', 'Hair'])
        if (kind === 'unit') out.unit = r.pick(['pcs', 'box', 'set'])
        if (kind === 'brand') out.brand = r.pick(['', 'Luna', 'Sol'])
        if (kind === 'text') out.description = `Text ${r.int(1, 5)}`
        if (kind === 'low') out.low_stock_threshold = r.int(1, 6)
        if (kind === 'price') { out.selling_price_usd = r.pick([9.99, 12.5, 15, 4.75]); if (r.chance(0.8)) out.selling_price_khr = Math.round(out.selling_price_usd * 4100) }
        if (kind === 'wholesale') out.wholesale_price_usd = r.pick([1, 2.5, 3])
        if (kind === 'cost') out.cost_price_usd = r.pick([1.1, 2.3456, 5.1])
        if (kind === 'discount') Object.assign(out, r.chance(0.6) ? { discount_enabled: 1, discount_percent: r.pick([10, 50]) } : { discount_enabled: 0, discount_percent: 0 })
        if (kind === 'expiry') Object.assign(out, { expiry_date: r.pick(['2027-01-01', '2027-06-30', null]), expiry_alert_days: r.pick([30, 45]) })
      }
      return Object.fromEntries(Object.entries(out).filter(([field, value]) => !same(row[field], value)))
    }
    /** The fields of one save that somebody else has set to another value since the form was opened. */
    const clashes = (id, row, change) => Object.keys(change).filter((field) => JUDGED.includes(field) && !same(now.get(id)[field], row[field]) && !same(now.get(id)[field], change[field]))
    // Fields saved as one: a clash on the partner of a changed field is a clash as well.
    const partnerClash = (id, row, change) => GROUPS.some((group) => group.some((field) => field in change) && group.some((field) => !same(now.get(id)[field], row[field])))
    const save = (as, id, payload, row) => send(as, 'PUT', `/api/products/${id}`, page.withSeen(payload, row))
    const judge = (answer, id, row, change, what) => {
      const held = clashes(id, row, change)
      if (answer.status < 300 && held.length) fail('a save never writes over somebody else', `${what} ${JSON.stringify(change)}, changed meanwhile: ${held}`)
      if (answer.status >= 300 && !held.length && !partnerClash(id, row, change)) fail('a save without a clash is accepted', `${what} ${JSON.stringify(change)}: ${answer.status} ${answer.text.slice(0, 260)}`)
    }
    const deps = (as) => ({
      fetchProductsByIds: (ids) => list(as, ids),
      buildPayload: (snapshot) => page.buildProductWritePayload(snapshot, { id: 1, name: as }),
      updateProduct: async (id, payload) => {
        if (plant === 'whole row') { const { seen: _seen, restore: _restore, userId: _id, userName: _name, ...fields } = payload; for (const [field, value] of Object.entries(fields)) if (JUDGED.includes(field)) world.exec(`UPDATE products SET ${field}=${value === null ? 'NULL' : typeof value === 'number' ? value : `'${value}'`} WHERE id=${id}`); world.fresh(); return { success: true } }
        const answer = await send(as, 'PUT', `/api/products/${id}`, payload)
        if (answer.status >= 400) throw new Error(`${answer.status} ${answer.text.slice(0, 200)}`)
        return plant === 'says nothing' ? { ...answer.json, kept: [] } : answer.json
      },
    })
    const steps = {
      async open() { const as = r.pick(PEOPLE), id = r.pick(IDS); opened.push({ as, id, row: (await list(as, [id]))[0] }); return `${as} opens ${id}` },
      async save() {
        let form = opened.length && r.chance(0.7) ? opened.splice(r.int(0, opened.length - 1), 1)[0] : null
        if (!form) { const as = r.pick(PEOPLE), id = r.pick(IDS); form = { as, id, row: (await list(as, [id]))[0] } }
        const { as, id, row } = form, change = typed(row, as); if (!Object.keys(change).length) return null
        const payload = formOf(row, change), answer = await save(as, id, payload, row), what = `${as} saves ${id} ${JSON.stringify(change)}`
        judge(answer, id, row, change, what)
        if (answer.status !== 200) return `${what}: refused ${answer.status}`
        settle(id, change)
        const latest = (await list(as, [id]))[0], sent = Object.keys(payload).filter((key) => JSON.stringify(payload[key] ?? '') !== JSON.stringify(row[key] ?? ''))
        history.push({ as, kind: 'edit', targets: [row], written: [latest], only: () => sent, undone: false })
        return what
      },
      async bulk() {
        const as = r.pick(['admin', 'boss']), ids = IDS.filter(() => r.chance(0.6)); if (!ids.length) return null
        const rows = await list(as, ids); if (r.chance(0.4)) { const did = await steps[r.pick(['sell', 'save'])](); if (did) log.push(`  in between: ${did}`) }
        const prices = r.chance(0.5), info = { category: r.pick(['Skin', 'Gift', 'Hair']), ...(r.chance(0.3) ? { low_stock_threshold: r.int(1, 6) } : {}) }
        const updates = new Map(rows.map((row) => [Number(row.id), prices ? { selling_price_usd: Math.round((Number(row.selling_price_usd) + 1) * 100) / 100, selling_price_khr: Number(row.selling_price_khr) + 4100 } : info]))
        const won = []
        for (const row of rows) {
          const id = Number(row.id), change = Object.fromEntries(Object.entries(updates.get(id)).filter(([field, value]) => !same(row[field], value)))
          const answer = await save(as, id, page.buildProductBulkUpdatePayload(updates.get(id), row, { id: 1, name: as }), row)
          judge(answer, id, row, change, `${as} bulk ${id}`)
          if (answer.status === 200) { settle(id, change); won.push(row) }
        }
        if (won.length) history.push({ as, kind: prices ? 'bulk price' : 'bulk edit', targets: won, written: won.map((row) => page.withUpdates(row, updates.get(Number(row.id)))), only: (id) => Object.keys(updates.get(id)), undone: false })
        return `${as} ${prices ? 'bulk price' : `bulk edit ${JSON.stringify(info)}`} on ${ids}: ${won.length} saved`
      },
      async catalogue() {
        const answer = await send('admin', 'POST', '/api/products/bulk-price-adjust', { direction: 'increase', amount: 1, fields: ['selling_price_usd'], client_request_id: shop.key('catalogue-price') })
        if (answer.status !== 200) return `catalogue refused ${answer.status}`
        for (const id of IDS) { now.get(id).selling_price_usd = Math.round((Number(now.get(id).selling_price_usd) + 1) * 1e4) / 1e4; now.get(id).selling_price_khr = stored(id).selling_price_khr }
        return 'whole catalogue + 1.00'
      },
      // A sale or a receipt moves the average cost by itself.
      async sell() { const id = r.pick(IDS), answer = await shop.sell({ items: [{ product: id, quantity: r.int(1, 3) }], status: 'awaiting_payment' }); now.get(id).cost_price_usd = stored(id).cost_price_usd; derive(id); return `sale of ${id}: ${answer.status}` },
      async receive() {
        const id = r.pick(IDS), answer = await shop.stockIn([{ product: id, branch: SHOP, quantity: r.int(5, 60), date: '2026-12-01', cost: r.pick([0.5, 9]) }]), row = stored(id)
        now.get(id).cost_price_usd = row.cost_price_usd; now.get(id).supplier = row.supplier; derive(id)
        return `receive ${id}: ${answer.status}`
      },
      async late() {
        const entry = history.length ? r.pick(history.slice(-6)) : null; if (!entry) return null
        const targets = entry.undone ? entry.written : entry.targets, written = entry.undone ? entry.targets : entry.written, stays = [], expected = new Map()
        for (const target of targets) {
          const id = Number(target.id), after = written.find((row) => Number(row.id) === id), only = new Set(entry.only(id)), next = {}
          for (const field of JUDGED) {
            if (!only.has(field) || same(target[field], after[field])) continue
            if (same(now.get(id)[field], after[field])) next[field] = target[field]
            else if (!same(now.get(id)[field], target[field])) stays.push(`${id}.${field}`)
          }
          for (const group of GROUPS) {
            const touched = group.some((field) => only.has(field) && !same(target[field], after[field]))
            if (touched && group.some((field) => !same(now.get(id)[field], after[field]) && !same(now.get(id)[field], target[field]))) for (const field of group) delete next[field]
          }
          expected.set(id, next)
        }
        const what = `${entry.as} ${entry.undone ? 'redo' : 'undo'} of ${entry.kind} on ${targets.map((target) => target.id)}`
        let kept
        try { kept = (await page.restoreProductSnapshotFields(targets, written, deps(entry.as), entry.only)).kept.flatMap((product) => product.changes.map((change) => `${product.id}.${change.field}`)) }
        catch (error) { if (error instanceof Broken) throw error; fail('an undo puts back what it can', `${what}: ${error.message.slice(0, 260)}`) }
        for (const [id, next] of expected) settle(id, next)
        check(what)
        const untold = stays.filter((name) => !kept.includes(name)); if (untold.length) fail('the person is told what stayed', `${what}: ${untold} stayed, told ${kept}`)
        if (stays.length) count('late with something kept')
        entry.undone = !entry.undone
        return `${what}${stays.length ? `, kept ${stays}` : ''}`
      },
      async ask() {
        const id = r.pick(IDS), row = (await list('junior', [id]))[0], change = typed(row, 'boss'); if (!Object.keys(change).length) return null
        const answer = await save('junior', id, formOf(row, change), row)
        if (answer.status === 200) fail('a review role never saves at once', answer.text.slice(0, 200))
        if (answer.status !== 202) fail('a waiting edit is taken', `${JSON.stringify(change)}: ${answer.status} ${answer.text.slice(0, 200)}`)
        waiting.push({ id, row, change, action: answer.json.pendingActionId })
        return `junior asks ${id} ${JSON.stringify(change)}`
      },
      async approve() {
        if (!waiting.length) return null
        const { id, row, change, action } = waiting.splice(r.int(0, waiting.length - 1), 1)[0], answer = await send('admin', 'POST', `/api/review/${action}/approve`, {}), what = `approve ${id} ${JSON.stringify(change)}`
        judge(answer, id, row, change, what)
        if (answer.status === 200) settle(id, change)
        return `${what}: ${answer.status}`
      },
      async two() {
        const id = r.pick(IDS), pair = ['admin', 'boss'], rows = [(await list('admin', [id]))[0], (await list('boss', [id]))[0]], changes = rows.map((row, i) => typed(row, pair[i]))
        if (changes.some((change) => !Object.keys(change).length)) return null
        const answers = await Promise.all(pair.map((as, i) => save(as, id, formOf(rows[i], changes[i]), rows[i]))), won = changes.filter((_, i) => answers[i].status === 200)
        const shared = Object.keys(changes[0]).filter((field) => field in changes[1] && !same(changes[0][field], changes[1][field]))
        if (won.length === 2 && shared.length) fail('two people on one field: one is told', `${id} ${JSON.stringify(changes)}`)
        if (!won.length) fail('two people at once: one is saved', answers.map((answer) => answer.text.slice(0, 200)).join(' | '))
        for (const change of won) settle(id, change)
        return `two at once on ${id} ${JSON.stringify(changes)}: ${answers.map((answer) => answer.status)}`
      },
    }
    const wheel = Object.entries(WEIGHTS).flatMap(([kind, n]) => Array(n).fill(kind))
    try {
      for (let i = 0; i < length; i += 1) { const kind = r.pick(wheel), said = await steps[kind](); count(said ? kind : `${kind} nothing to do`); if (said) log.push(said); check(said ?? kind) }
    } catch (error) { if (!(error instanceof Broken)) throw error; outcome = { rule: error.rule, message: error.message, log: log.slice(-8) } }
  })
  return outcome
}
