import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

// Four faults found by reading the code against how phones and tablets behave (28 Dec 2026), each tried here with the real parts in a real browser:
//   - an iPhone held sideways (it gets the PC layout): the menu or the prices stood under the island;
//   - the account menu of the top bar: a tap on the page beside it left it open and pressed what lay there;
//   - "Record Sale As" at the till: on a low screen with a notice in it, Close and the choices could not be reached;
//   - the contact list beside a field: its lower rows lay under the keyboard.
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const appSource = read('src/App.tsx'), posSource = read('src/components/pos/POS.tsx')
const shell = /<main\b[^>]*?className=(\{`[^`]*`\})/.exec(appSource)?.[1]
assert.ok(shell, 'the class list of the page shell')
const picker = posSource.slice(posSource.indexOf('{showStatusPicker && (') + '{showStatusPicker && ('.length, posSource.indexOf('{showAddCustomer || showAddDelivery ? (')).trim().replace(/\)\}$/, '')
assert.ok(picker.startsWith('<div') && picker.includes('data-pos-status-option'), 'the window of the till is found')

const fixture = String.raw`
  import React, { useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import Sidebar from '/src/components/navigation/Sidebar.tsx'
  import AlphaIndexRail from '/src/components/shared/AlphaIndexRail.tsx'
  import KeyboardRoom from '/src/components/shared/KeyboardRoom.tsx'
  import Sentences from '/src/components/shared/Sentences.tsx'
  import SavingBlockedNote from '/src/components/shared/SavingBlockedNote.tsx'
  import CashShiftNote from '/src/components/shifts/CashShiftNote.tsx'
  import { cashShiftNoteText } from '/src/components/pos/posCashShiftGate.ts'
  import ContactPicker from '/src/components/contacts/ContactPicker.tsx'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import '/src/styles/main.css'
  import '/src/components/sales/reports/reports-surface.css'
  const params = new URLSearchParams(location.search), pack = params.get('lang') === 'km' ? km : en, t = key => pack[key] || key
  if (params.get('lang') === 'km') { document.documentElement.lang = 'km'; document.body.classList.add('lang-km') }
  window.__presses = 0; window.__closed = 0
  const app = { ...FALLBACK_APP_CONTEXT, t, language: params.get('lang') || 'en', page: 'products', user: { id: 1, name: 'Admin', role_name: 'Administrator' }, canAccessPage: () => true, hasPermission: () => true, getPermissionTier: () => 'full', can: () => true }

  // The two rows of App.tsx around the menu and the page, with the page shell's own class list.
  function Shell() {
    const inlineMobileNavigation = true, mobileHeaderVisible = true, appUpdate = false
    const shell = ${shell.slice(1, -1)}
    return <div id="app-root" className="flex h-screen flex-col overflow-hidden"><div className="flex min-h-0 flex-1 overflow-hidden">
      <Sidebar />
      <main className={shell}>
        <button type="button" data-below onClick={() => { window.__presses += 1 }} style={{ position: 'absolute', top: 380, left: 60 }}>On the page</button>
        <div data-content style={{ height: 20, background: '#ccc' }}><span data-price style={{ float: 'right' }}>$1.00</span></div>
        <div data-reports-hub=""><div data-report>Report</div></div>
        <AlphaIndexRail letters={['A', 'B', 'C']} onJump={() => {}} />
      </main>
    </div></div>
  }
  function Till() {
    const loading = false, savingBlocked = true, savingBlockedText = t('pos_saving_needs_connection'), posTenderCovers = true, primaryBranchFilterId = 1, primaryBranchName = 'Shop', posShift = { state: null }
    const posCashGate = { kind: 'block', shiftState: 'closed', action: 'ask_reopen', openerName: 'Admin' }
    const closeStatusPicker = () => { window.__closed += 1 }, getPosStatusLabel = (status, translate) => translate('status_' + status), resolvePosSaleStatus = status => status, notify = () => {}, handleCheckout = () => {}
    return (${picker})
  }
  function Contacts() {
    const [value, setValue] = useState('')
    const contacts = Array.from({ length: 8 }, (_, n) => ({ id: n + 1, name: 'Supplier ' + (n + 1), phone: '012 000 00' + n }))
    return <div style={{ position: 'absolute', left: 20, top: Number(params.get('at')), width: 300 }}><ContactPicker contacts={contacts} value={value} onChange={setValue} ariaLabel="Supplier" /></div>
  }
  const Scene = { shell: Shell, till: Till, contacts: Contacts }[params.get('scene')]
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Scene /></AppContext.Provider>)
`
const browser = await launchResolveFixture('device-shapes', fixture)
const insets = (left: number, right: number, bottom = 0) => browser.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom, left, right } })
type Box = { left: number; right: number; top: number; bottom: number }
const box = (selector: string) => browser.evaluate<Box>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } })()`)

await browser.run('PASS device shapes: sideways iPhone, tap beside the account menu, Record Sale As on a low screen, a list above the keyboard', async () => {
  const failed: string[] = []
  const scene = async (name: string, run: () => Promise<void>) => { try { await run() } catch (error) { failed.push(name); console.error(`FAIL ${name}: ${error instanceof Error ? error.message : error}`) } }

  // 844 x 390, 59 px at each side under the island or the round corner
  await scene('an iPhone held sideways', async () => {
  await openCold(browser, 844, 'scene=shell', "document.querySelector('aside nav button') && document.querySelector('[data-report]')", 390)
  const shape = async () => ({
    menu: await box('aside'), page: await box('[data-content]'), price: await box('[data-price]'), report: await box('[data-report]'), rail: await box('[data-alpha-rail]'),
    icon: Math.min(...await browser.evaluate<number[]>("[...document.querySelectorAll('aside button, aside img, aside svg')].filter(node => node.getBoundingClientRect().width > 0).map(node => node.getBoundingClientRect().left)")),
  })
  const flat = await shape()
  assert.equal(flat.menu.right, 220, 'control: without an island the menu is 220 px wide')
  assert.equal(flat.page.right, 844, 'control: and the page reaches the edge')
  await insets(59, 59); await browser.pause(200)
  const notched = await shape()
  assert.equal(notched.menu.left, 0, 'the colour of the menu reaches the edge')
  assert.ok(notched.icon >= 59, `its icons stand clear of the island (${notched.icon})`)
  assert.ok(notched.price.right <= 844 - 59, `turned the other way, the prices do too (${notched.price.right})`)
  assert.equal(notched.page.left, notched.menu.right, 'nothing is left free between the menu and the page')
  assert.equal(notched.menu.right, 279, 'the menu keeps its 220 px of room')
  assert.ok(notched.rail.left >= notched.menu.right, `the letters stand beside the menu, not on it (${notched.rail.left})`)
  assert.equal(Math.round(notched.report.left - notched.page.left), Math.round(flat.report.left - flat.page.left), 'a report has the same margin as without an island: the room is not left twice')
  await insets(0, 0)
  })

  // On a phone and on an upright iPad
  await scene('a tap beside the account menu', async () => {
  for (const [width, height] of [[390, 844], [744, 1101]]) {
    await openCold(browser, width, 'scene=shell', "document.querySelector('header .bos-nav-avatar')", height)
    const open = () => browser.evaluate<boolean>("Boolean(document.querySelector('header [data-bos-profile-action]'))")
    await browser.mouseClick('header .bos-nav-avatar'); await browser.pause(150)
    assert.equal(await open(), true, `${width}: control: the menu is open`)
    await browser.mouseClick('[data-below]'); await browser.pause(150)
    assert.deepEqual([await open(), await browser.evaluate('window.__presses')], [false, 0], `${width}: a tap on the page closes it and presses nothing`)
    await browser.mouseClick('[data-below]'); await browser.pause(100)
    assert.equal(await browser.evaluate('window.__presses'), 1, `${width}: control: the next tap is the page's again`)
  }
  })

  // With both notices in it
  await scene('Record Sale As on a low screen', async () => {
  for (const lang of ['en', 'km']) for (const [width, height, side, bottom] of [[844, 390, 59, 21], [390, 844, 0, 34], [320, 568, 0, 0]]) {
    const label = `${lang} ${width}x${height}`
    await openCold(browser, width, `scene=till&lang=${lang}`, "document.querySelector('[data-pos-status-option]')", height)
    await insets(side, side, bottom); await browser.pause(200)
    const inside = (name: string, at: Box) => assert.ok(at.top >= 0 && at.bottom <= height - bottom + 0.5 && at.left >= side && at.right <= width - side, `${label}: ${name} is in sight ${JSON.stringify(at)}`)
    inside('Close', await box('h3 + button'))
    for (const status of ['completed', 'awaiting_payment', 'awaiting_delivery']) {
      await browser.evaluate(`(document.querySelector('[data-pos-status-option="${status}"]').scrollIntoView({ block: 'nearest' }), true)`); await browser.pause(60)
      inside(status, await box(`[data-pos-status-option="${status}"]`))
    }
    inside('Close, after scrolling', await box('h3 + button'))
    await browser.mouseClick('h3 + button')
    assert.equal(await browser.evaluate('window.__closed'), 1, `${label}: Close answers`)
    await insets(0, 0)
  }
  })

  // An iPad held sideways, with and without the keyboard (an iPhone or iPad keeps the page's height, only the visible part shrinks)
  const visible = async (height: number) => {
    await browser.evaluate(`(() => { Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => ${height} }); window.visualViewport.dispatchEvent(new Event('resize')); return true })()`)
    await browser.pause(250)
  }
  await scene('the contact list above the keyboard', async () => {
  for (const at of [100, 280]) {
    await openCold(browser, 1133, `scene=contacts&at=${at}`, "document.querySelector('input')", 712)
    await browser.evaluate("(document.querySelector('input').focus(), true)"); await browser.pause(250)
    const field = await box('input'), free = await box('[role=listbox]')
    assert.ok(free.top >= field.bottom && free.bottom <= 712, `${at}: control: without a keyboard the list stands under the field ${JSON.stringify(free)}`)
    await visible(340)
    const list = await box('[role=listbox]')
    assert.ok(list.top >= 0 && list.bottom <= 340, `${at}: above the keyboard the whole list is in sight ${JSON.stringify(list)}`)
    assert.ok(list.top >= field.bottom || list.bottom <= field.top, `${at}: and it does not cover the field`)
    await browser.evaluate("(document.querySelector('[role=option]:last-child').scrollIntoView({ block: 'nearest' }), true)"); await browser.pause(60)
    const last = await box('[role=option]:last-child')
    assert.ok(last.bottom <= list.bottom + 0.5 && last.top >= list.top - 0.5, `${at}: its last row can be reached ${JSON.stringify(last)}`)
    await visible(712)
    assert.equal((await box('[role=listbox]')).bottom - (await box('[role=listbox]')).top, free.bottom - free.top, `${at}: the keyboard gone, the list has its full height again`)
  }
  })
  assert.deepEqual(failed, [], 'every scene holds')
})
