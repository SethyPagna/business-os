// Operation and Note as a person sees them, in the real stock window and in the Set No Stock question: both languages, a small phone, a phone held sideways,
// a PC, and text at twice its size (owner, A258 and A263, 27 Dec 2026). What they do is in stockSessionKindNote and stockKindShortConfirms.
// Run: node tests/stockKindNoteBrowser.test.ts        with pictures: SHOTS=<folder> node tests/stockKindNoteBrowser.test.ts
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

const fixture = String.raw`
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import FastStockInModal from '/src/components/inventory/FastStockInModal.tsx'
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
  window.fetch = async (input) => new Response(JSON.stringify(String(input.url ?? input).includes('/api/batches')
    ? { batches: [{ id: 11, quantity: 6, received_at: '2026-09-12T03:00:00.000Z', lot_code: '2026-09-12', batch_number: 1, is_active: 1 }] } : {}), { status: 200, headers: { 'content-type': 'application/json' } })
  const app = { ...FALLBACK_APP_CONTEXT, t: key => pack[key] || key, language: params.get('lang') || 'en', user: { id: 1, username: 'fixture', role_code: 'admin', role_permissions: { all: true } }, can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', usdSymbol: '$', exchangeRate: 4100, canWriteToServer: true }
  function Window() {
    return <FastStockInModal tr={tr} notify={() => {}} onClose={() => {}} onDone={() => {}} initialMode="remove" branchOptions={[{ value: '1', label: 'Main branch' }]} defaultBranchId="1"
      initialProduct={{ id: 7, name: 'Hydrating serum 30ml', barcode: '8850001', stock_quantity: 6, branch_stock: [{ branch_id: 1, quantity: 6 }] }} />
  }
  function Question() {
    const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
    React.useEffect(() => { void askStockKindNote({ title: tr('bulk_out_of_stock'), items: [{ label: tr('products'), value: 3 }, { label: tr('quantity'), value: '14 → 0' }], confirmLabel: tr('bulk_out_of_stock') }).then(answer => { window.__answer = answer }) }, [])
    return stockKindNoteDialog
  }
  const Scene = params.get('scene') === 'question' ? Question : Window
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
const PRESS = { window: '[data-stock-session-entry] .btn-primary', question: '[role=dialog] .bg-red-600' }

await browser.run('PASS Operation and Note in both languages: 320 px, a phone sideways, a PC and text at twice its size', async () => {
  for (const scene of ['window', 'question'] as const) for (const lang of ['en', 'km']) for (const [width, height, large] of [[320, 568, false], [390, 844, false], [844, 390, false], [1280, 800, false], [390, 844, true]] as const) {
    const label = `${scene} ${lang} ${width}x${height}${large ? ' twice the text' : ''}`, words = packs[lang]
    await openCold(browser, width, `scene=${scene}&lang=${lang}${large ? '&large' : ''}`, "document.querySelectorAll('[data-stock-kind-note] input[type=radio]').length === 3", height)
    const choices = await boxes('[data-stock-kind-note] label:has(input[type=radio])')
    assert.deepEqual(choices.map((box) => box.text), [words.stock_kind_count, words.stock_kind_broken, words.stock_kind_lost], label)
    if (!large) assert.equal(new Set(choices.map((box) => Math.round(box.top))).size, 1, `${label}: the three stand in one row`)
    for (const box of choices) assert.ok(box.bottom - box.top >= 43.5 && box.right - box.left >= 44, `${label}: ${box.text} is large enough for a finger`)

    // Pressed with nothing given: both gaps are said, in red and in words, and the first one has the focus.
    await browser.mouseClick(PRESS[scene]); await browser.pause(120)
    const text = await browser.evaluate<string>("document.querySelector('[data-stock-kind-note]').textContent")
    assert.ok(text.includes(words.stock_kind_required) && text.includes(words.stock_note_required), `${label}: both sentences ${text}`)
    assert.equal(await browser.evaluate("document.activeElement.value"), 'count', `${label}: the focus is on the first gap`)
    const wide = await browser.evaluate<string[]>("[document.scrollingElement, ...document.querySelectorAll('.modal-scroll, [data-stock-kind-note], [data-stock-kind-note] *')].filter(node => node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && !node.matches('input, .sr-only')).map(node => node.tagName + '.' + node.className)")
    assert.deepEqual(wide, [], `${label}: nothing is wider than its place`)
    for (const selector of ['[data-stock-kind-note] label:has(input[value=lost])', '[data-stock-kind-note] input[type=text]', PRESS[scene]]) {
      const at = await inView(selector)
      assert.ok(at.top >= -0.5 && at.bottom <= height + 0.5 && at.left >= 0 && at.right <= width + 0.5, `${label}: ${selector} can be brought into sight ${JSON.stringify(at)}`)
    }
    if (lang === 'km') await browser.khmerRoom(label, '[data-stock-kind-note]', 5)
    if (shots) {
      mkdirSync(shots, { recursive: true })
      await browser.evaluate("(document.querySelector('[data-stock-kind-note]').scrollIntoView({ block: 'nearest' }), true)"); await browser.pause(60)
      const { data } = await browser.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(path.join(shots, `${label.replaceAll(' ', '-')}.png`), Buffer.from(data, 'base64'))
    }
  }

  // With the keyboard alone: the arrows choose, Tab goes to the note, Escape goes back without an answer.
  await browser.open(1280, 'scene=question&lang=en', "document.querySelectorAll('[data-stock-kind-note] input[type=radio]').length === 3", 800)
  await browser.mouseClick(PRESS.question); await browser.pause(120)
  await browser.press('ArrowRight'); await browser.pause(60)
  assert.equal(await browser.evaluate("document.querySelector('[data-stock-kind-note] input[type=radio]:checked')?.value"), 'broken')
  await browser.press('Tab'); await browser.pause(60)
  assert.equal(await browser.evaluate("document.activeElement.type"), 'text', 'Tab goes on to the note')
  await browser.press('Escape'); await browser.pause(150)
  assert.equal(await browser.evaluate('window.__answer === null && !document.querySelector("[role=dialog]")'), true, 'Escape goes back; an operation alone is not work to be asked about')
})
