// Setting a missing supplier from the stock-in invoice window (owner list G19). Mounts the real ledger, window, picker and question.
//
// Run: node tests/contactStockInSupplier.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const OWNER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', role_permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(OWNER) } })
const notices: string[] = []
const appFor = (user: Record<string, unknown>) => ({
  t, notify: (message: unknown) => { notices.push(String(message)) }, user, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true,
  hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${Number(v || 0).toFixed(2)}`, fmtKHR: (v: unknown) => `${v}`,
  usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true,
})

const group = (supplier_key: string, supplier_name: string | null) => ({ supplier_key, supplier_name, received_day: '2026-12-26', line_count: 2, units_received: 5, cost_usd: 10, lines_without_cost: 0, credit_lines: 0 })
const lines = [{ id: 11, product_name: 'Lip balm' }, { id: 12, product_name: 'Face wash' }]

let failed = 0
const mounted: MountedSurface[] = []
async function check(name: string, run: () => Promise<void>): Promise<void> {
  notices.length = 0
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally { for (const surface of mounted.splice(0)) await surface.unmount() }
}

type Outcome = 'taken' | 'gone' | 'lost' | 'already'
const refusals = {
  taken: () => Object.assign(new Error('Some received dates already have a supplier.'), { status: 409, code: 'supplier_already_set' }),
  gone: () => Object.assign(new Error('Some received dates are gone.'), { status: 409, code: 'received_date_gone' }),
  lost: () => new Error('Failed to fetch'),
}

async function open(options: { user?: Record<string, unknown>; outcome?: Outcome; more?: Array<Record<string, unknown>>; secondPage?: boolean; readsFailOnce?: boolean } = {}) {
  const shown = [...lines, ...(options.more ?? [])]
  const log = { reports: 0, lineReads: 0, sent: [] as unknown[][] }
  let failRead = false
  const surface = await harness.mount({
    component: 'components/contacts/StockInInvoicesSection.tsx', props: { t }, app: appFor(options.user ?? OWNER),
    doubles: {
      'api/contactReadTransport.ts': {
        getStockInInvoiceReport: async () => { log.reports += 1; return { invoices: [group('none', null), group('name:kim', 'Kim'), group('id:3', 'Linked Co')], total_invoices: 3, totals: {} } },
        getStockInInvoiceLines: async (query: { page: number }) => {
          log.lineReads += 1
          if (failRead) { failRead = false; throw new Error('Failed to fetch') }
          if (!options.secondPage) return { lines: shown, total_lines: shown.length }
          return { lines: query.page === 2 ? [{ id: 21, product_name: 'Soap' }] : shown, total_lines: 101 }
        },
      },
      'api/contactsTransport.ts': { getSuppliers: async () => [{ id: 5, name: 'Kim Heng' }] },
      'api/contactWriteTransport.ts': {
        attributeSupplierLots: async (...args: unknown[]) => {
          log.sent.push(args)
          failRead = !!options.readsFailOnce
          if (options.outcome === 'already') return { success: true, updated: 0, already: true }
          if (options.outcome) throw refusals[options.outcome]()
          return { success: true, updated: (args[1] as number[]).length }
        },
      },
    },
  })
  mounted.push(surface)
  await surface.settle()
  return { surface, log }
}

const buttons = (surface: MountedSurface, label: string) => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.trim() === label)
const marks = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-set-supplier') !== null)
const rows = (surface: MountedSurface) => surface.findAll((n) => n.tagName === 'TR' && n.getAttribute('aria-haspopup') === 'dialog')
const ticks = (surface: MountedSurface) => surface.findAll((n) => n.getAttribute('data-lot-tick') !== null)
const save = (surface: MountedSurface) => surface.find((n) => n.getAttribute('data-lot-supplier-save') !== null, 'Save')
const disabled = (node: MemoryNode) => node.getAttribute('disabled') !== null
const checked = (surface: MountedSurface) => ticks(surface).map((box) => (box as unknown as { checked: boolean }).checked)
const untick = async (surface: MountedSurface, index: number) => {
  await surface.call(ticks(surface)[index], 'onChange', [{ target: { checked: false } }])
  await surface.settle()
}
const selectAll = async (surface: MountedSurface) => {
  const box = () => surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'checkbox' && n.parentNode!.textContent.trim() === pack.select_all, 'Select all')
  await surface.call(box(), 'onChange', [{ target: { checked: true } }])
  await surface.settle()
}
const attempt = async (surface: MountedSurface) => {
  await surface.click(save(surface))
  await surface.click(buttons(surface, pack.save).at(-1)!)
}
const done = (n: number) => `Supplier set to Kim Heng. Lines: ${n}`

async function pickSupplier(surface: MountedSurface, name: string) {
  const input = () => surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'lot-supplier-supplier', 'supplier box')
  await surface.call(input(), 'onFocus', [{ target: input(), currentTarget: input() }])
  await surface.settle()
  await surface.type(input(), name)
}

try {
  await check('only a row without a linked supplier offers to set one', async () => {
    const { surface } = await open()
    const table = rows(surface)
    assert.equal(table.length, 3)
    assert.deepEqual(table.map((row) => row.querySelectorAll('[data-set-supplier]').length), [1, 1, 0])
    assert.equal(table[0].querySelector('[data-set-supplier]')!.textContent, pack.set_supplier)
  })

  await check('without the right to see suppliers nothing of it is drawn', async () => {
    const { surface } = await open({ user: { id: 9, organization_id: 1, name: 'Staff', role_code: 'employee', permissions: { products: true, contacts: true } } })
    assert.equal(marks(surface).length, 0)
    await surface.click(rows(surface)[0])
    assert.equal(ticks(surface).length, 0)
    assert.equal(surface.findAll((n) => n.getAttribute('data-lot-supplier-save') !== null).length, 0)
  })

  await check('every line is ticked, the question names the count and the supplier, and the ticked dates are sent', async () => {
    const { surface, log } = await open()
    await surface.click(rows(surface)[0])
    assert.equal(ticks(surface).length, 2)
    assert.ok(ticks(surface).every((box) => (box as unknown as { checked: boolean }).checked), 'all ticked at first')
    assert.ok(disabled(save(surface)), 'no supplier yet')
    await pickSupplier(surface, 'Kim Heng')
    assert.ok(!disabled(save(surface)))
    const before = { ...log }
    await surface.click(save(surface))
    assert.ok(surface.text().includes('Set supplier to Kim Heng? Lines: 2'), 'the question counts lines')
    assert.equal(log.sent.length, 0, 'nothing is sent before the answer')
    await surface.click(buttons(surface, pack.save).at(-1)!)
    assert.deepEqual(log.sent, [[5, [11, 12]]])
    assert.ok(notices.includes(done(2)), notices.join('; '))
    assert.ok(log.reports > before.reports, 'the list and totals are read again')
    assert.ok(log.lineReads > before.lineReads, 'the open window is read again')
    assert.equal(ticks(surface).length, 2, 'the window stays open')
  })

  await check('a received date that is no longer active has no tick box and is never sent', async () => {
    const { surface, log } = await open({ more: [{ id: 13, product_name: 'Old cream', is_active: 0 }, { id: 14, product_name: 'Serum', is_active: 1 }] })
    await surface.click(rows(surface)[1])
    assert.match(surface.text(), /Old cream/)
    assert.equal(ticks(surface).length, 3)
    await pickSupplier(surface, 'Kim Heng')
    await surface.click(save(surface))
    await surface.click(buttons(surface, pack.save).at(-1)!)
    assert.deepEqual(log.sent, [[5, [11, 12, 14]]])
  })

  await check('an unticked line is left out', async () => {
    const { surface, log } = await open()
    await surface.click(rows(surface)[1])
    await surface.call(ticks(surface)[0], 'onChange', [{ target: { checked: false } }])
    await surface.settle()
    await pickSupplier(surface, 'Kim Heng')
    await surface.click(save(surface))
    assert.ok(surface.text().includes('Set supplier to Kim Heng? Lines: 1'))
    await surface.click(buttons(surface, pack.save).at(-1)!)
    assert.deepEqual(log.sent, [[5, [12]]])
    assert.deepEqual(checked(surface), [false, true], 'the line that was taken out stays out after the save')
    assert.ok(disabled(save(surface)), 'the next supplier is picked anew')
  })

  for (const [outcome, said] of [['taken', 'supplier_already_set'], ['gone', 'supplier_line_gone'], ['lost', null]] as const) {
    await check(`a save that fails (${outcome}) keeps the unticks and the supplier, says why and reads again`, async () => {
      const { surface, log } = await open({ outcome })
      await surface.click(rows(surface)[0])
      await untick(surface, 0)
      await pickSupplier(surface, 'Kim Heng')
      const before = { ...log }
      await attempt(surface)
      assert.ok(notices.includes(said ? pack[said] : 'Failed to fetch'), notices.join('; '))
      assert.ok(log.reports > before.reports && log.lineReads > before.lineReads, 'read again')
      assert.deepEqual(checked(surface), [false, true])
      assert.ok(!disabled(save(surface)), 'the supplier stays picked')
    })
  }

  await check('a repeat the server says is already done reads as saved, with the lines sent', async () => {
    const { surface } = await open({ outcome: 'already' })
    await surface.click(rows(surface)[0])
    await pickSupplier(surface, 'Kim Heng')
    await attempt(surface)
    assert.ok(notices.includes(done(2)), notices.join('; '))
  })

  await check('lines that could not be read again can be asked for again', async () => {
    const { surface } = await open({ outcome: 'lost', readsFailOnce: true })
    await surface.click(rows(surface)[0])
    await pickSupplier(surface, 'Kim Heng')
    await attempt(surface)
    assert.equal(ticks(surface).length, 0)
    await surface.click(buttons(surface, pack.retry).at(-1)!)
    assert.equal(ticks(surface).length, 2)
  })

  await check('Select all adds and takes away only the lines of the page in view', async () => {
    const { surface } = await open({ secondPage: true })
    await surface.click(rows(surface)[0])
    await untick(surface, 0)
    const turn = async (label: string) => {
      await surface.click(surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === label && n.getAttribute('disabled') === null)[0])
    }
    await turn(pack.next)
    assert.deepEqual(checked(surface), [true])
    await selectAll(surface)
    assert.deepEqual(checked(surface), [false])
    await selectAll(surface)
    assert.deepEqual(checked(surface), [true])
    await turn(pack.back)
    assert.deepEqual(checked(surface), [false, true], 'the untick of the other page stands')
  })

  await check('on a phone row the mark stands beside the name, not inside the scrolling name', async () => {
    const { surface } = await open()
    const inPhoneRows = marks(surface).filter((mark) => {
      for (let node = mark.parentNode; node; node = node.parentNode) if ((node as MemoryNode).tagName === 'BUTTON') return true
      return false
    })
    assert.equal(inPhoneRows.length, 2)
    assert.equal(inPhoneRows.filter((mark) => mark.parentNode!.className.includes('detail-scroll-text')).length, 0)
  })

  await check('closing with a supplier picked asks before discarding it', async () => {
    const { surface } = await open()
    await surface.click(rows(surface)[0])
    await pickSupplier(surface, 'Kim Heng')
    await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.close, 'X'))
    assert.match(surface.text(), new RegExp(pack.unsaved_changes_title.replace('?', '\\?')))
  })
} finally {
  await harness.close()
}
if (failed) process.exit(1)
console.log('contactStockInSupplier: all checks passed')
