// Reason and Note as a person sees them, in the real stock window, under a received date's quantity and in the Set No Stock question: both languages, a small
// phone, a phone held sideways, a PC, and text at twice its size (owner, A263 and A274, 28 Dec 2026); also a higher Set, the list of old losses and Manage reasons.
// What they do is in stockSessionKindNote, receivedDatesMounted, stockKindShortConfirms, stockSetNewDate, oldLossesMounted and stockReasonMarks.
// Run: node tests/stockKindNoteBrowser.test.ts        with pictures at 390 and 1440: SHOTS=<folder> node tests/stockKindNoteBrowser.test.ts
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

const fixture = String.raw`
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import FastStockInModal from '/src/components/inventory/FastStockInModal.tsx'
  import ManageBatchesModal from '/src/components/inventory/ManageBatchesModal.tsx'
  import OldLossesModal from '/src/components/inventory/OldLossesModal.tsx'
  import StockReasonsManagerModal from '/src/components/shared/StockReasonsManagerModal.tsx'
  import { useStockKindNoteDialog } from '/src/components/inventory/useStockKindNoteDialog.tsx'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import '@fontsource/noto-sans-khmer/400.css'
  import '@fontsource/noto-sans-khmer/600.css'
  import '/src/styles/main.css'
  const params = new URLSearchParams(location.search), pack = params.get('lang') === 'km' ? km : en
  const tr = (key, fallback) => pack[key] ?? fallback ?? key
  if (params.get('lang') === 'km') { document.documentElement.lang = 'km'; document.body.classList.add('lang-km') }
  if (params.has('large')) document.documentElement.style.fontSize = '200%'
  localStorage.clear()
  const losses = [['expired', 14, 31], ['', 9, 12], ['ខូចពេលដឹកជញ្ជូន', 6, 8], ['box fell from the shelf while moving to the other branch, two bottles open', 2, 2], ['stock take', 1, 40]]
  const held = quantity => [{ branch_id: 1, branch_name: 'Main branch', quantity }, { branch_id: 2, branch_name: 'Warehouse', quantity: 0 }]
  const answers = [
    ['/api/inventory/reasons', { items: [['Broken', 'broken'], ['Correction', 'none'], ['Expired', 'broken'], ['Given to a customer as a sample at the counter', null], ['Missing', 'lost'], ['Return damaged', 'broken']].map(([label, counts_as]) => ({ type: 'adjust', label, counts_as })) }],
    ['/api/inventory/unsorted-losses', { success: true, items: losses.map(([text, rows, quantity]) => ({ text, rows, quantity, usd: 0, unvalued_rows: 0, first_at: null, last_at: null })) }],
    ['/api/batches', { batches: [{ id: 11, quantity: 6, branches: held(6), received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1, is_active: 1, supplier_name: 'Leang Import' }] }],
  ]
  window.fetch = async (input) => new Response(JSON.stringify(answers.find(([url]) => String(input.url ?? input).includes(url))?.[1] ?? {}), { status: 200, headers: { 'content-type': 'application/json' } })
  const app = { ...FALLBACK_APP_CONTEXT, t: key => pack[key] || key, language: params.get('lang') || 'en', user: params.has('staff') ? { id: 4, username: 'fixture', role_code: 'staff', role_permissions: { inventory: true, products: true, product_cost_view: false, product_cost_edit: false } }
    : { id: 1, username: 'fixture', role_code: 'admin', role_permissions: { all: true } }, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', usdSymbol: '$', exchangeRate: 4100, canWriteToServer: true }
  function Window() {
    return <FastStockInModal tr={tr} notify={() => {}} onClose={() => {}} onDone={() => {}} initialMode={params.get('mode') ?? 'remove'} branchOptions={[{ value: '1', label: 'Main branch' }]} defaultBranchId="1"
      initialProduct={{ id: 7, name: 'Hydrating serum 30ml', barcode: '8850001', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }} />
  }
  function Question() {
    const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
    React.useEffect(() => { void askStockKindNote({ title: tr('bulk_out_of_stock'), items: [{ label: tr('products'), value: 3 }, { label: tr('quantity'), value: '14 → 0' }], confirmLabel: tr('bulk_out_of_stock') }).then(answer => { window.__answer = answer }) }, [])
    return stockKindNoteDialog
  }
  function Dates() {
    return <ManageBatchesModal product={{ id: 7, name: 'Hydrating serum 30ml', unit: 'pcs' }} branchSelectOptions={[{ value: '1', label: 'Main branch' }, { value: '2', label: 'Warehouse' }]} defaultBranchId="1"
      canEditBatches canChangeSupplier notify={() => {}} onClose={() => {}} onChanged={() => {}} t={key => pack[key]} tr={tr} />
  }
  const Scene = { question: Question, dates: Dates, losses: () => <OldLossesModal tr={tr} onClose={() => {}} />, reasons: () => <StockReasonsManagerModal onClose={() => {}} /> }[params.get('scene')] ?? Window
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Scene /></AppContext.Provider>)
`
const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const browser = await launchResolveFixture('stock-kind-note', fixture)
const shots = process.env.SHOTS
type Box = { left: number; right: number; top: number; bottom: number; text: string }
const boxes = (selector: string) => browser.evaluate<Box[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, text: node.textContent } })`)
const inView = async (selector: string): Promise<Box> => {
  await browser.evaluate(`(document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'nearest' }), true)`)
  await browser.pause(60)
  return (await boxes(selector))[0]
}
const PRESS = { window: '[data-stock-session-line] .btn-primary', question: '[role=dialog] .bg-red-600', dates: '[data-received-date] .btn-primary' }
const REASON = '[data-stock-kind-note] [data-app-select-button]', READY = `document.querySelector('${REASON}:not([disabled])')`
const picture = async (label: string, width: number) => {
  if (!shots || (width !== 390 && width !== 1440)) return
  mkdirSync(shots, { recursive: true })
  const { data } = await browser.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(shots, `${label.replaceAll(' ', '-')}.png`), Buffer.from(data, 'base64'))
}
const typeNumber = async (scope: string, value: string) => {
  await browser.evaluate(`(() => { const box = document.querySelector(${JSON.stringify(`${scope} input[type=number]`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, ${JSON.stringify(value)}); box.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await browser.pause(120)
}
const tooWide = () => browser.evaluate<string[]>("[document.scrollingElement, ...document.querySelectorAll('.modal-scroll, [data-stock-session-line], [data-stock-session-line] *, [data-stock-kind-note], [data-stock-kind-note] *, [data-old-losses] *, [data-reason-list-editor], [data-reason-row]')].filter(node => node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && !node.matches('input, .sr-only, .truncate, .detail-scroll-text, .stock-qty-word')).map(node => node.tagName + '.' + node.className)")

await browser.run('PASS Reason and Note in both languages: 320 px, a phone sideways, a PC and text at twice its size', async () => {
  for (const scene of ['window', 'dates', 'question'] as const) for (const lang of ['en', 'km']) for (const [width, height, large] of [[320, 568, false], [390, 844, false], [844, 390, false], [1440, 900, false], [390, 844, true]] as const) {
    const label = `${scene} ${lang} ${width}x${height}${large ? ' twice the text' : ''}`, words = packs[lang]
    await openCold(browser, width, `scene=${scene}&lang=${lang}${large ? '&large' : ''}`, scene === 'dates' ? "document.querySelector('[data-received-date] button')" : READY, height)
    if (scene === 'dates') {
      await browser.evaluate(`([...document.querySelectorAll('[data-received-date] button')].find(button => button.textContent.trim() === ${JSON.stringify(words.edit)}).click(), true)`)
      await browser.pause(150)
      assert.equal(await browser.evaluate("document.querySelector('[data-stock-kind-note]') === null"), true, `${label}: nothing is asked before the quantity changes`)
      await typeNumber('[data-received-date]', '4')
      await browser.pause(150)
    }
    const [box] = await boxes(REASON)
    assert.equal(box.text, words.stock_reason_choose, `${label}: nothing is chosen`)
    assert.ok(box.bottom - box.top >= 43.5, `${label}: large enough for a finger`)

    // Pressed with nothing given: both gaps are said, in red and in words, and the first one has the focus.
    await browser.mouseClick(PRESS[scene]); await browser.pause(120)
    const text = await browser.evaluate<string>("document.querySelector('[data-stock-kind-note]').textContent")
    assert.ok(text.includes(words.stock_reason_required) && text.includes(words.stock_note_required), `${label}: both sentences ${text}`)
    assert.equal(await browser.evaluate(`document.activeElement === document.querySelector('${REASON}')`), true, `${label}: the focus is on the first gap`)
    assert.deepEqual(await tooWide(), [], `${label}: nothing is wider than its place`)
    const [reasonBox] = await boxes(REASON), [noteBox] = await boxes('[data-stock-kind-note] input[type=text]')
    if (width >= 640) assert.ok(Math.abs(noteBox.top - reasonBox.top) < 1 && noteBox.left > reasonBox.right, `${label}: both in one row ${JSON.stringify([reasonBox, noteBox])}`)
    else assert.ok(noteBox.top > reasonBox.bottom, `${label}: the note is below the reason`)
    for (const selector of [REASON, '[data-stock-kind-note] input[type=text]', PRESS[scene]]) {
      const at = await inView(selector)
      assert.ok(at.top >= -0.5 && at.bottom <= height + 0.5 && at.left >= 0 && at.right <= width + 0.5, `${label}: ${selector} can be brought into sight ${JSON.stringify(at)}`)
    }
    if (lang === 'km') await browser.khmerRoom(label, '[data-stock-kind-note]', 5)
    await browser.evaluate("(document.querySelector('[data-stock-kind-note]').scrollIntoView({ block: 'nearest' }), true)"); await browser.pause(60)
    if (!large) await picture(label, width)

    // The list stands above the window and inside the screen, and one tap chooses.
    await inView(REASON)
    await browser.mouseClick(REASON); await browser.pause(120)
    const [menu] = await boxes('[data-app-select-menu]')
    assert.ok(menu.top >= 0 && menu.bottom <= height && menu.left >= 0 && menu.right <= width, `${label}: the list is inside the screen ${JSON.stringify(menu)}`)
    if (scene === 'window' && !large) await picture(`${label} list`, width)
    await browser.mouseClick('[data-app-select-option=Expired]'); await browser.pause(120)
    assert.equal((await boxes(REASON))[0].text, words.expired, `${label}: chosen, in the person's language`)
    assert.equal(await browser.evaluate(`document.querySelector('[data-stock-kind-note]').textContent.includes(${JSON.stringify(words.stock_reason_required)})`), false, `${label}: its red goes`)
  }

  for (const lang of ['en', 'km']) for (const [width, height] of [[320, 568], [390, 844], [1440, 900]] as const) {
    const words = packs[lang], at = `${lang} ${width}x${height}`
    // A higher Set with a new received date: the date and the cost say that they are needed, and only the Note is asked.
    await openCold(browser, width, `mode=set&lang=${lang}`, "document.querySelector('[data-stock-session-line] input[type=number]')", height)
    await typeNumber('[data-stock-session-line]', '9')
    await browser.mouseClick('[data-stock-session-line] [data-app-select-button]'); await browser.pause(120)
    await browser.mouseClick('[data-app-select-option=new]'); await browser.pause(150)
    const marked = await browser.evaluate<string[]>("[...document.querySelectorAll('[data-stock-session-line] [data-required-mark]')].map(mark => mark.parentElement.textContent)")
    assert.deepEqual(marked, [words.supplier, words.received_date, words.set_to, words.cost, words.stock_note].map((name) => `${name}*`), `raise ${at}: what is needed has the asterisk`)
    const [supplier] = await boxes('[data-stock-session-shared] [data-required-mark]'), [supplierBox] = await boxes('#stock-session-supplier')
    assert.ok(supplier.left > supplierBox.left + 60 && supplier.right < supplierBox.right && supplier.top >= supplierBox.top && supplier.bottom <= supplierBox.bottom, `raise ${at}: so has the supplier, after its name ${JSON.stringify([supplier, supplierBox])}`)
    const [markSize, nameSize] = await browser.evaluate<string[]>("['[data-stock-session-shared] [data-required-mark]', '#stock-session-supplier'].map(selector => getComputedStyle(document.querySelector(selector)).fontSize)")
    assert.equal(markSize, nameSize, `raise ${at}: in the size of the name, so it does not touch it`)
    assert.equal(await browser.evaluate("document.querySelectorAll('.ring-red-400').length"), 0, `raise ${at}: nothing is red before Add is pressed`)
    assert.deepEqual(await tooWide(), [], `raise ${at}: nothing is wider than its place`)
    if (lang === 'km') await browser.khmerRoom(`raise ${at}`, '[data-stock-session-line]', 3)
    await picture(`raise ${at}`, width)

    // A person without the right to a cost: no cost, not even an empty box.
    await openCold(browser, width, `mode=add&staff&lang=${lang}`, "document.querySelector('[data-stock-session-line] input[type=number]')", height)
    assert.equal(await browser.evaluate(`document.querySelector('[data-stock-session-line]').textContent.includes(${JSON.stringify(words.cost)})`), false, `staff ${at}`)
    assert.deepEqual(await tooWide(), [], `staff ${at}: nothing is wider than its place`)

    // Old losses: one tap for each text.
    await openCold(browser, width, `scene=losses&lang=${lang}`, "document.querySelectorAll('[data-old-loss]').length === 5", height)
    const taps = await boxes('[data-old-loss] button')
    assert.equal(taps.length, 15, at)
    for (const box of taps) assert.ok(box.bottom - box.top >= 43.5 && box.right <= width, `losses ${at}: ${box.text} is large enough for a finger`)
    assert.deepEqual(await tooWide(), [], `losses ${at}: nothing is wider than its place`)
    if (lang === 'km') await browser.khmerRoom(`losses ${at}`, '[data-old-losses]', 10)
    await picture(`losses ${at}`, width)

    // Manage reasons: what each one counts as, at the end of its row; the reason itself keeps room to be read.
    await openCold(browser, width, `scene=reasons&lang=${lang}`, "document.querySelectorAll('[data-reason-row]').length === 6", height)
    const marks = await boxes('[data-reason-row] [data-app-select-button]'), rowBoxes = await boxes('[data-reason-row]'), names = await boxes('[data-reason-row] > div:first-child')
    assert.deepEqual(marks.map((box) => box.text), ['broken', 'no_loss', 'broken', 'not_set', 'lost', 'broken'].map((mark) => words[mark === 'broken' || mark === 'lost' ? `stock_kind_${mark}` : `stock_reason_${mark}`]), `reasons ${at}`)
    for (const [index, box] of marks.entries()) assert.ok(box.right <= rowBoxes[index].right && names[index].right <= box.left && names[index].right - names[index].left >= 70, `reasons ${at}: ${JSON.stringify([names[index], box])}`)
    assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('[data-reason-row] [data-app-select-selected], [data-reason-label], [data-reason-heading]')].filter(word => word.scrollWidth > word.clientWidth + 1 || word.scrollHeight > word.clientHeight + 1 && !word.matches('[data-app-select-selected]')).map(word => word.textContent)"), [], `reasons ${at}: every word is whole, a long reason on more lines`)
    const [heading] = await boxes('[data-reason-heading]')
    assert.ok(heading.text === words.stock_reason_counts_as && Math.abs(heading.left - marks[0].left) <= 1 && Math.abs(heading.right - marks[0].right) <= 1 && heading.bottom <= marks[0].top, `reasons ${at}: the heading stands over the marks ${JSON.stringify([heading, marks[0]])}`)
    assert.deepEqual(await tooWide(), [], `reasons ${at}: nothing is wider than its place`)
    if (lang === 'km') await browser.khmerRoom(`reasons ${at}`, '[data-reason-list-editor]', 5)
    await picture(`reasons ${at}`, width)
    await browser.mouseClick('[data-reason-tab=transfer]'); await browser.pause(120)
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-reason-heading]').length"), 0, `reasons ${at}: the other tabs have no such column`)

    // Somebody who is no administrator reads the marks, under the same heading; pencil and bin stand only beside the reason that has none.
    await openCold(browser, width, `scene=reasons&staff=1&lang=${lang}`, "document.querySelectorAll('[data-reason-row]').length === 6", height)
    const read = await boxes('[data-reason-row] > span:nth-child(2):not(:empty)'), [over] = await boxes('[data-reason-heading]')
    assert.deepEqual([read.length, (await boxes('[data-reason-row] button')).length], [5, 2], `reasons staff ${at}`)
    for (const box of read) assert.ok(Math.abs(box.left - over.left) <= 1 && Math.abs(box.right - over.right) <= 1, `reasons staff ${at}: under the heading ${JSON.stringify([box, over])}`)
    assert.deepEqual(await tooWide(), [], `reasons staff ${at}: nothing is wider than its place`)
    await picture(`reasons staff ${at}`, width)
  }

  // With the keyboard alone: the arrows open the list and choose, Escape closes only the list, Tab goes to the note, Escape goes back without an answer.
  await browser.open(1280, 'scene=question&lang=en', READY, 800)
  await browser.mouseClick(PRESS.question); await browser.pause(120)
  // Out of the way: a pointer resting on the open list chooses the row under it.
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
  await browser.press('ArrowDown'); await browser.pause(120)
  await browser.press('Escape'); await browser.pause(120)
  assert.deepEqual(await browser.evaluate("[document.querySelectorAll('[data-app-select-menu]').length, document.querySelectorAll('[role=dialog]').length]"), [0, 1], 'Escape closes the list, not the question')
  for (const key of ['ArrowDown', 'ArrowDown', 'Enter']) { await browser.press(key); await browser.pause(100) }
  assert.equal((await boxes(REASON))[0].text, 'Broken')
  await browser.press('Tab'); await browser.pause(60)
  assert.equal(await browser.evaluate("document.activeElement.type"), 'text', 'Tab goes on to the note')
  await browser.press('Escape'); await browser.pause(150)
  assert.equal(await browser.evaluate('window.__answer === null && !document.querySelector("[role=dialog]")'), true, 'Escape goes back; a reason alone is not work to be asked about')
})
