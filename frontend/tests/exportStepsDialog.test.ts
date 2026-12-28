import assert from 'node:assert/strict'
import test, { after, afterEach } from 'node:test'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { exportIsCut, exportRangeSuffix, exportRangeText, readAllByCursor } from '../src/utils/exportSteps.ts'

type Rows = Array<Record<string, unknown>>
const harness = await createHarness({ observe: ['utils/csv.ts', 'utils/xlsxExport.ts', 'utils/exportOptions.ts', 'utils/useViewport.ts'] })
const shown: MountedSurface[] = []
afterEach(async () => { for (const surface of shown.splice(0)) await surface.unmount() })
after(() => harness.close())

const people: Rows = [{ name: 'សុខា', phone: '012' }, { name: 'Dara', phone: '' }]
const columns = [{ key: 'name', label: 'Name' }, { key: 'phone', label: 'Phone' }]

async function open(overrides: Record<string, unknown> = {}, extra: Record<string, Record<string, unknown>> = {}) {
  const saved: Array<{ kind: string; name: string; rows: Rows }> = []
  const notices: string[] = []
  let closed = 0
  const props = {
    title: 'Export customers',
    fileBaseName: 'customers',
    sources: [{ id: 'all', label: 'All matching', load: async () => ({ rows: people, total: 2, stopped: false }) }],
    columns,
    rememberKey: `test-${Math.random()}`,
    t: () => undefined,
    onClose: () => { closed += 1 },
    notify: (message: string) => { notices.push(message) },
    canExport: () => true,
    ...overrides,
  }
  const surface = await harness.mount({
    component: 'components/shared/ExportStepsDialog.tsx',
    props,
    app: { t: () => undefined },
    doubles: {
      'utils/xlsxExport.ts': { downloadXLSX: (name: string, rows: Rows) => { saved.push({ kind: 'xlsx', name, rows }) } },
      'utils/csv.ts': { downloadCSV: (name: string, rows: Rows) => { saved.push({ kind: 'csv', name, rows }) } },
      ...extra,
    } as never,
  })
  shown.push(surface)
  return { surface, props, saved, notices, closed: () => closed }
}

const stepRows = (surface: MountedSurface): string[] => surface.findAll((node) => Boolean(propsOf(node)['data-export-step'])).map((node) => String(propsOf(node)['data-export-step']))
const panel = (surface: MountedSurface): MemoryNode => surface.find((node) => Boolean(propsOf(node)['data-export-panel']), 'the open step')
const openStep = (surface: MountedSurface): string => String(propsOf(panel(surface))['data-export-panel'])

test('one source without dates: columns, file, check; the count is the number of rows read, and the file holds them all', async () => {
  const { surface, saved, closed } = await open()
  assert.deepEqual(stepRows(surface), ['columns', 'file', 'check'])
  assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Export').length, 0, 'nothing can be saved before the check')
  await surface.click(surface.button('Next'))
  assert.equal(openStep(surface), 'file')
  await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(surface.button('Next'))
  assert.equal(openStep(surface), 'check')
  assert.match(panel(surface).textContent, /^2 records$/)
  assert.equal(saved.length, 0, 'the check alone saves nothing')
  await surface.click(surface.button('Export'))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].kind, 'csv')
  assert.match(saved[0].name, /^customers-\d{4}-\d{2}-\d{2}\.csv$/)
  assert.deepEqual(saved[0].rows, [{ Name: 'សុខា', Phone: '012' }, { Name: 'Dara', Phone: '' }])
  assert.equal(closed(), 1)
})

test('a choice names its own file and the dates it holds end the name', async () => {
  const load = async () => ({ rows: people, total: 2, stopped: false })
  const { surface, saved } = await open({ sources: [{ id: 'part', label: 'Part', fileName: 'customers-part', fileRange: { startDate: '2026-12-01', endDate: '2026-12-27' }, load }] })
  await surface.click(surface.button(/^File/)); await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(surface.button(/^Check/))
  await surface.click(surface.button('Export'))
  assert.equal(saved[0].name, 'customers-part-2026-12-01_to_2026-12-27.csv')
})

test('a read that is no longer current makes no file and closes; a later read is asked on its own', async () => {
  let current = true, reads = 0
  const load = async () => { reads += 1; const mine = reads; return { rows: people, total: 2, stopped: false, stillCurrent: () => mine > 1 || current } }
  const sources = [{ id: 'all', label: 'All', load }]
  const first = await open({ sources })
  await first.surface.click(first.surface.button(/^Check/))
  current = false
  await first.surface.click(first.surface.button('Export'))
  assert.equal(first.saved.length, 0)
  assert.equal(first.closed(), 1)
  // A surface finds in the whole document, so the first window goes before the second is opened.
  shown.splice(shown.indexOf(first.surface), 1)
  await first.surface.unmount()
  const second = await open({ sources })
  await second.surface.click(second.surface.button(/^Check/))
  await second.surface.click(second.surface.button('Export'))
  await second.surface.waitFor(() => second.closed() === 1, 'the second window to close')
  assert.equal(second.saved.length, 1)
})

test('fewer rows than the server counted: the window says so and no file can be saved, until a second read is whole', async () => {
  let reads = 0
  const { surface, saved } = await open({ sources: [{ id: 'all', label: 'All matching', load: async () => { reads += 1; return { rows: reads === 1 ? people.slice(0, 1) : people, total: 2, stopped: false } } }] })
  await surface.click(surface.button('Next')); await surface.click(surface.button('Next'))
  assert.match(panel(surface).textContent, /Only 1 of 2 records arrived\. No file was saved\./)
  assert.equal(propsOf(surface.button('Export')).disabled, true)
  await surface.call(surface.button('Export'), 'onClick', [{}])
  assert.equal(saved.length, 0)
  await surface.click(surface.button('Try again'))
  assert.match(panel(surface).textContent, /^2 records$/)
  assert.equal(propsOf(surface.button('Export')).disabled, false)
})

test('a read that fails says no file was saved and can be tried again', async () => {
  const { surface, saved } = await open({ sources: [{ id: 'all', label: 'All', load: async () => { throw new Error('No connection.') } }] })
  await surface.click(surface.button('Next')); await surface.click(surface.button('Next'))
  assert.match(panel(surface).textContent, /No connection\. Export stopped\. No file was saved\./)
  assert.ok(surface.button('Try again'))
  assert.equal(saved.length, 0)
})

test('several sources: what comes first, dates only where the rows follow a time; the dates start at the page and go to the reader', async () => {
  const asked: unknown[] = []
  const { surface } = await open({
    pageRange: { startDate: '2026-12-01', endDate: '2026-12-27' },
    sources: [
      { id: 'matching', label: 'All matching', dated: true, detail: 'Type: Rent', load: async (request: { range: unknown }) => { asked.push(request.range); return { rows: people, total: 2, stopped: false } } },
      { id: 'page', label: 'This page', count: 1, load: async (request: { range: unknown }) => { asked.push(request.range); return { rows: people.slice(0, 1), total: 1, stopped: false } } },
    ],
  })
  assert.deepEqual(stepRows(surface), ['what', 'dates', 'columns', 'file', 'check'])
  assert.match(surface.text(), /01\/12\/2026 – 27\/12\/2026/)
  await surface.click(surface.button(/^Check/))
  assert.deepEqual(asked, [{ startDate: '2026-12-01', endDate: '2026-12-27', startTime: '', endTime: '' }])
  assert.match(panel(surface).textContent, /^2 recordsType: Rent$/)

  await surface.click(surface.button(/^File/)); await surface.click(surface.button(/^Check/))
  assert.equal(asked.length, 1, 'going back for the file type does not read again')

  await surface.click(surface.button(/^What to export/))
  await surface.click(surface.button(/^This page/, panel(surface)))
  assert.deepEqual(stepRows(surface), ['what', 'columns', 'file', 'check'])
  await surface.click(surface.button(/^Check/))
  assert.deepEqual(asked[1], null)
  assert.match(panel(surface).textContent, /^1 record$/)
})

test('the count of the page stands beside a choice only while the dates are the page\'s', async () => {
  const load = async () => ({ rows: people, total: 2, stopped: false })
  const { surface } = await open({
    pageRange: { startDate: '2026-12-27', endDate: '2026-12-27' },
    sources: [{ id: 'matching', label: 'All matching', dated: true, count: 12, load }, { id: 'ticked', label: 'Selected', count: 3, load }],
  })
  const counts = () => ['All matching', 'Selected'].map((label) => surface.button(new RegExp(`^${label}`), panel(surface)).textContent)
  assert.deepEqual(counts(), ['All matching12', 'Selected3'])
  await surface.click(surface.button(/^Dates/))
  await surface.click(surface.button(/^All time/))
  await surface.click(surface.button(/^What to export/))
  assert.deepEqual(counts(), ['All matching', 'Selected3'])
})

test('an answer that comes after the choice changed is thrown away', async () => {
  let finishSlow: (value: unknown) => void = () => {}
  let slowSignal: AbortSignal | null = null
  const { surface } = await open({
    sources: [
      { id: 'slow', label: 'Slow', load: ({ signal }: { signal: AbortSignal }) => { slowSignal = signal; return new Promise((done) => { finishSlow = done }) } },
      { id: 'fast', label: 'Fast', load: async () => ({ rows: people.slice(0, 1), total: 1, stopped: false }) },
    ],
  })
  await surface.click(surface.button(/^Check/))
  await surface.click(surface.button(/^What to export/)); await surface.click(surface.button('Fast', panel(surface)))
  await surface.click(surface.button(/^Check/))
  assert.equal(slowSignal!.aborted, true)
  finishSlow({ rows: people, total: 2, stopped: false })
  await surface.settle()
  assert.match(panel(surface).textContent, /^1 record$/)
})

test('no column, no export; no right, no file', async () => {
  let allowed = true
  const { surface, saved, closed } = await open({ canExport: () => allowed })
  const boxes = surface.findAll((node) => node.tagName === 'INPUT')
  for (const box of boxes) await surface.call(box, 'onChange', [{ target: { checked: false } }])
  assert.match(surface.text(), /Pick at least one column\./)
  assert.equal(propsOf(surface.button(/^Check/)).disabled, true)
  await surface.click(surface.button('Select all'))
  await surface.click(surface.button(/^Check/))
  allowed = false
  await surface.call(surface.button('Export'), 'onClick', [{}])
  assert.equal(saved.length, 0)
  assert.equal(closed(), 1, 'a right taken away closes the window')
})

test('the right is asked again after the file code has loaded, and a window closed meanwhile saves nothing', async () => {
  const gate = () => { let open: () => void = () => {}; const wait = new Promise<void>((done) => { open = done }); return { wait, open: () => open() } }
  for (const how of ['right taken away', 'window closed'] as const) {
    let allowed = true
    const hold = gate()
    const { surface, saved } = await open({ canExport: () => allowed }, { 'utils/exportOptions.ts': { projectExportRows: (rows: Rows) => { hold.open(); return rows } } })
    await surface.click(surface.button(/^File/)); await surface.click(surface.button(/^CSV/, panel(surface)))
    await surface.click(surface.button(/^Check/))
    const pressed = (propsOf(surface.button('Export')).onClick as () => void)()
    await hold.wait
    if (how === 'right taken away') allowed = false
    else { shown.splice(shown.indexOf(surface), 1); await surface.unmount() }
    await pressed
    await new Promise((done) => setTimeout(done, 50))
    assert.equal(saved.length, 0, how)
    if (how === 'right taken away') { shown.splice(shown.indexOf(surface), 1); await surface.unmount() }
  }
})

test('rows without a trustworthy count are never saved: no total, or a reader that stopped early', async () => {
  for (const answer of [{ rows: people, total: Number.NaN, stopped: false }, { rows: people, total: 2, stopped: true }, { rows: people, total: undefined, stopped: false }]) {
    const { surface } = await open({ sources: [{ id: 'all', label: 'All', load: async () => answer }] })
    await surface.click(surface.button(/^Check/))
    assert.match(panel(surface).textContent, /^Export stopped\. No file was saved\.Try again$/)
    assert.equal(propsOf(surface.button('Export')).disabled, true)
  }
})

test('the choice goes away on the page: the window starts again and says what it holds now', async () => {
  const all = { id: 'all', label: 'All matching', load: async () => ({ rows: people, total: 2, stopped: false }) }
  const { surface, props } = await open({ sources: [{ id: 'ticked', label: 'Selected', load: async () => ({ rows: people.slice(0, 1), total: 1, stopped: false }) }, all] })
  await surface.click(surface.button(/^Check/))
  assert.match(panel(surface).textContent, /^1 record$/)
  await surface.render({ ...props, sources: [all, { ...all, id: 'other', label: 'Other' }] })
  assert.equal(openStep(surface), 'what')
  assert.equal(propsOf(surface.button(/^All matching/, panel(surface)))['aria-pressed'], true)
  await surface.render({ ...props, sources: [all] })
  assert.equal(openStep(surface), 'columns', 'a step that is no longer asked never leaves an empty window')
})

test('two columns with one name stay two columns', async () => {
  const { surface, saved } = await open({ columns: [{ key: 'name', label: 'Name' }, { key: 'phone', label: 'Name' }] })
  await surface.click(surface.button(/^Check/)); await surface.click(surface.button('Export'))
  assert.equal(saved[0].kind, 'xlsx', 'Excel is the first choice')
  assert.deepEqual(saved[0].rows[0], { Name: 'សុខា', 'Name (2)': '012' })
})

test('PDF: the print page gets the right to ask again; more rows than a phone can print are refused in words', async () => {
  const printed: Array<Record<string, unknown>> = []
  let ask: () => boolean = () => false
  const doubles = { 'utils/exportOptions.ts': { openPrintExport: (input: Record<string, unknown>, canPrint: () => boolean) => { printed.push(input); ask = canPrint; return true } } }
  const first = await open({}, doubles)
  await first.surface.click(first.surface.button(/^File/)); await first.surface.click(first.surface.button(/^PDF/, panel(first.surface)))
  await first.surface.click(first.surface.button(/^Check/)); await first.surface.click(first.surface.button('Export'))
  assert.equal(printed.length, 1)
  assert.ok(String(printed[0].subtitle).endsWith('2 records'), String(printed[0].subtitle))
  assert.equal(first.closed(), 1)
  shown.splice(shown.indexOf(first.surface), 1); await first.surface.unmount()
  assert.equal(ask(), true, 'still allowed after the window has closed')

  const many = Array.from({ length: 5001 }, (_, index) => ({ name: String(index), phone: '' }))
  const second = await open({ sources: [{ id: 'all', label: 'All', load: async () => ({ rows: many, total: 5001, stopped: false }) }] }, doubles)
  await second.surface.click(second.surface.button(/^File/)); await second.surface.click(second.surface.button(/^PDF/, panel(second.surface)))
  await second.surface.click(second.surface.button(/^Check/))
  assert.match(panel(second.surface).textContent, /PDF holds up to 5,000 records\. Choose Excel or CSV\./)
  assert.equal(propsOf(second.surface.button('Export')).disabled, true)
})

test('on a phone the open step stands under its own row', async () => {
  const { surface } = await open({}, { 'utils/useViewport.ts': { useIsCompactViewport: () => true } })
  const row = surface.find((node) => propsOf(node)['data-export-step'] === 'columns', 'the columns row')
  assert.equal(row.children.length, 2)
  assert.match(row.textContent, /Phone/)
  await surface.click(surface.button('Next'))
  assert.equal(surface.find((node) => propsOf(node)['data-export-step'] === 'columns', 'the columns row').children.length, 1)
  assert.equal(document.activeElement, panel(surface), 'the keyboard goes to the step that opened')
})

test('reading to the end by the place the server names', async () => {
  const signal = new AbortController().signal
  const quiet = { signal, onProgress: () => {} }
  const key = (row: number) => row
  const pages: Record<string, { rows: number[]; next: string | null; total?: number }> = { start: { rows: [1, 2], next: '2', total: 3 }, 2: { rows: [3], next: null } }
  const seen: string[] = []
  const whole = await readAllByCursor(async (from) => pages[from ?? 'start'], key, { signal, onProgress: (loaded, total) => { seen.push(`${loaded}/${total}`) } })
  assert.deepEqual(whole, { rows: [1, 2, 3], total: 3, stopped: false })
  assert.deepEqual(seen, ['2/3', '3/3'])
  const cut = (answer: { rows: unknown[]; total: number; stopped: boolean }) => exportIsCut(answer as never)
  assert.equal(cut(whole), false)

  let calls = 0
  const circle = await readAllByCursor(async (from) => ({ rows: [calls++], next: from === '1' ? '2' : '1', total: 9 }), key, quiet)
  assert.ok(circle.stopped && calls <= 3, 'two places that name each other end the walk')
  assert.equal(cut(await readAllByCursor(async (from) => (from ? { rows: [2, 3], next: null } : { rows: [1, 2], next: '2', total: 4 }), key, quiet)), true, 'a row that came twice hides one that did not come')
  assert.equal(cut(await readAllByCursor(async () => ({ rows: [], next: '5', total: 0 }), key, quiet)), true)
  assert.equal(cut(await readAllByCursor(async () => ({ rows: [1], next: null }), key, quiet)), true, 'no count, no proof')
  assert.equal(cut({ rows: [1, 2], total: 1, stopped: false }), false, 'a row added while reading is welcome')

  const stopped = new AbortController(); stopped.abort()
  await assert.rejects(readAllByCursor(async () => ({ rows: [1], next: null }), key, { signal: stopped.signal, onProgress: () => {} }))
})

test('dates in words and in the file name', () => {
  assert.equal(exportRangeText({ startDate: '', endDate: '' }), '')
  assert.equal(exportRangeText({ startDate: '2026-12-27', endDate: '2026-12-27' }), '27/12/2026')
  assert.equal(exportRangeText({ startDate: '2026-12-01', startTime: '08:00', endDate: '' }), '01/12/2026 08:00 – …')
  const names = [
    null, { startDate: '', endDate: '' }, { startDate: '2026-12-01', endDate: '' }, { startDate: '', endDate: '2026-12-01' }, { startDate: '2026-12-01', endDate: '2026-12-01' },
    { startDate: '2026-12-01', endDate: '2026-12-01', startTime: '08:00', endTime: '12:00' }, { startDate: '2026-12-01', endDate: '2026-12-27' },
  ].map(exportRangeSuffix)
  assert.deepEqual(names.slice(2), ['from-2026-12-01', 'to-2026-12-01', '2026-12-01', '2026-12-01_0800_to_2026-12-01_1200', '2026-12-01_to_2026-12-27'])
  assert.equal(new Set(names).size, names.length, 'different times, different names')
})
