import assert from 'node:assert/strict'
import { launchResolveFixture, openCold } from './resolveBrowserFixture.ts'

// "Continue with Telegram" in a real browser with the real styles: the account sheet of the website (before, while waiting, signed in), Contacts > Members
// with a member open, and the switch in the Website Editor. Each at four widths in both languages: nothing runs over the edge, nothing is cut, every
// button of a phone can be hit.
const fixture = String.raw`
  import React, { useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import CatalogAccountSection from '/src/components/catalog/CatalogAccountSection.tsx'
  import PortalSheet from '/src/components/catalog/PortalSheet.tsx'
  import TelegramSignInPanel from '/src/components/catalog/editor/TelegramSignInPanel.tsx'
  import MembersTab from '/src/components/contacts/MembersTab.tsx'
  import { resolveStorefrontCopy } from '/src/components/catalog/portalLanguagePacks.ts'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import '/src/styles/main.css'
  const params = new URLSearchParams(location.search), language = params.get('lang') || 'en', pack = language === 'km' ? km : en, t = key => pack[key] || key
  if (language === 'km') { document.documentElement.lang = 'km'; document.body.classList.add('lang-km') }
  const member = (id, fields) => ({ id, memberCode: 'W-7KQ4-M9XD', name: 'Sokha Chan', phone: '012345678', status: 'active', version: 1, createdAt: '2026-12-20T03:00:00.000Z', lastSeenAt: '2026-12-27T03:00:00.000Z',
    phoneProvedAt: '2026-12-20T03:00:00.000Z', telegram: true, customer: null, suggestions: [], ...fields })
  const customer = { id: 701, name: 'Sokha Chan with a rather long customer name', number: 'LC-9701' }
  const answers = {
    '/api/portal-telegram/try:POST': { link: 'https://t.me/example_test_bot?start=NOT-A-REAL-try', expiresInSeconds: 900 },
    '/api/portal/auth/telegram/start': { token: 'NOT-A-REAL-token', link: 'https://t.me/example_test_bot?start=NOT-A-REAL-token', code: 47, retryAfterMs: 600000, pollForMs: 1800000 },
    '/api/portal/account/devices': { count: 3 },
    '/api/portal-members': { items: [member(1, { customer }), member(2, { suggestions: [customer], name: 'A member whose name on Telegram is quite long indeed' }), member(3, { status: 'suspended' })], more: true },
    '/api/portal-members/1/history': { items: [{ id: 1, action: 'link', userName: 'sok', note: 'at the till', createdAt: '2026-12-21T03:00:00.000Z', customerBefore: null, customerAfter: customer.name }], devices: 2 },
    '/api/portal-telegram/try': { tried: params.get('state') === 'tried', switch: 'false', step: params.get('state') === 'no-mark' ? 'no-mark' : null },
    '/api/portal-telegram': { state: ['no-mark', 'tried'].includes(params.get('state')) ? 'connected' : params.get('state') || 'connected', bot: 'example_test_bot', since: '2026-12-28T03:00:00.000Z', lastErrorAt: '2026-12-28T04:00:00.000Z' },
  }
  const realFetch = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const { pathname } = new URL(typeof input === 'string' ? input : input.url, location.href)
    return pathname.startsWith('/api/') ? new Response(JSON.stringify(answers[pathname + ':' + ((init || {}).method || 'GET')] || answers[pathname] || {}), { status: 200, headers: { 'content-type': 'application/json' } }) : realFetch(input, init)
  }
  const app = { ...FALLBACK_APP_CONTEXT, t, language, user: { id: 1, name: 'Admin', role_code: 'admin', permissions: { all: true } }, settings: { customer_portal_telegram_signin_enabled: 'true' }, saveSettings: async () => ({ success: true }),
    can: () => true, hasPermission: () => true, getPermissionTier: () => 'full', navigateTo() {}, notify() {} }
  const copy = (key, fallback = '', fallbackKm = fallback) => resolveStorefrontCopy(language, key => key, key, fallback, fallbackKm)
  function Sheet({ signedIn }) {
    return <PortalSheet label="Account" copy={copy} onClose={() => {}}>
      <CatalogAccountSection copy={copy} account={signedIn ? { membershipId: 'W-7KQ4-M9XD', name: 'Sokha Chan', email: null } : null} ready busy={false} error="" signIn={async () => true} signUp={async () => true} signOut={() => {}}
        clearError={() => {}} cartCount={2} wishlistCount={1} consentLocale={language} adoptTelegramSession={async () => true} />
    </PortalSheet>
  }
  const scenes = { sheet: () => <Sheet />, account: () => <Sheet signedIn />, members: () => <div className="p-3 sm:p-6"><MembersTab t={t} notify={() => {}} /></div>, editor: () => <div className="p-3"><TelegramSignInPanel /></div> }
  const Scene = scenes[params.get('scene')]
  createRoot(document.getElementById('root')).render(<AppContext.Provider value={app}><Scene /></AppContext.Provider>)
`
const browser = await launchResolveFixture('telegram-signin', fixture)

// What stands over the edge, what is cut, and (on a phone) what is too small to hit. Words inside a sentence are links of the line, not buttons.
const faults = (width: number, scope: string) => browser.evaluate<string[]>(`(() => {
  const root = document.querySelector(${JSON.stringify(scope)}), found = []
  if (document.documentElement.scrollWidth > ${width}) found.push('the page is ' + document.documentElement.scrollWidth + ' px wide')
  for (const node of root.querySelectorAll('*')) {
    const box = node.getBoundingClientRect()
    if (!box.width || !box.height || node.closest('.sr-only')) continue
    const name = node.tagName + ' "' + (node.textContent || '').trim().slice(0, 30) + '"'
    if (box.left < -1 || box.right > ${width} + 1) found.push(name + ' runs over the edge: ' + Math.round(box.left) + ' to ' + Math.round(box.right))
    const style = getComputedStyle(node)
    if (style.overflowX === 'hidden' && node.scrollWidth > node.clientWidth + 1 && node.childElementCount === 0) found.push(name + ' is cut')
    if (${width} < 640 && node.matches('button, a.inline-flex, input:not([type=checkbox])') && box.height < 39.5) found.push(name + ' is ' + Math.round(box.height) + ' px high')
  }
  return found
})()`)

type Scene = { name: string; query: string; ready: string; scope: string; before?: string; after?: string; khmer: number }
const SHEET = '[role="dialog"]'
const scenes: Scene[] = [
  { name: 'the button', query: 'scene=sheet', ready: "document.querySelector('[data-portal-telegram=start]')", scope: SHEET, khmer: 3 },
  { name: 'waiting', query: 'scene=sheet', ready: "document.querySelector('[data-portal-telegram=start]')", before: '[data-portal-telegram=start] button', after: "document.querySelector('[data-portal-telegram=waiting]')", scope: SHEET, khmer: 3 },
  { name: 'signed in', query: 'scene=account', ready: "document.querySelector('[data-portal-devices-row]')", scope: SHEET, khmer: 4 },
  { name: 'the list of members', query: 'scene=members', ready: "document.querySelectorAll('[data-member-row]').length === 3", scope: '#root', khmer: 2 },
  { name: 'one member', query: 'scene=members', ready: "document.querySelectorAll('[data-member-row]').length === 3", before: '[data-member-row="1"] button', after: "document.querySelector('#member-note') && document.querySelector('[role=dialog] section')", scope: SHEET, khmer: 8 },
  { name: 'the switch, connected', query: 'scene=editor', ready: "document.querySelector('[data-telegram-signin-panel]')", scope: '#root', khmer: 2 },
  { name: 'the try, no mark', query: 'scene=editor&state=no-mark', ready: "document.querySelectorAll('[data-telegram-signin-panel] button').length === 2", scope: '#root', khmer: 4 },
  { name: 'the try, waiting for the phone', query: 'scene=editor&state=tried', ready: "document.querySelectorAll('[data-telegram-signin-panel] button').length === 2", before: '[data-telegram-signin-panel] > div:last-of-type button', after: "document.querySelector('[data-telegram-signin-panel] a[href^=\"https://t.me/\"]')", scope: '#root', khmer: 4 },
  { name: 'the switch, wrong bot', query: 'scene=editor&state=other_bot', ready: "document.querySelector('[data-telegram-signin-panel=other_bot]')", scope: '#root', khmer: 2 },
]

await browser.run('PASS Continue with Telegram: the sheet, the members and the switch at four widths in both languages', async () => {
  const failed: string[] = []
  for (const scene of scenes) for (const language of ['en', 'km']) for (const width of [320, 390, 768, 1440]) {
    const label = `${scene.name}, ${language}, ${width}`
    try {
      await openCold(browser, width, `${scene.query}&lang=${language}`, scene.ready)
      if (scene.before) {
        await browser.mouseClick(scene.before)
        await browser.waitFor(label, async () => (await browser.evaluate<boolean>(`Boolean(${scene.after})`)) || null)
        await browser.pause(150)
      }
      const found = await faults(width, scene.scope)
      assert.ok(!found.length, found.join('; '))
      if (language === 'km') await browser.khmerRoom(label, scene.scope, scene.khmer)
    } catch (error) { failed.push(`${label}: ${error instanceof Error ? error.message : error}`) }
  }
  // The one thing a customer must see without scrolling on the smallest phone: the number and the button to Telegram.
  await openCold(browser, 320, 'scene=sheet&lang=km', scenes[1].ready, 568)
  await browser.mouseClick(scenes[1].before!)
  await browser.waitFor('waiting on a small phone', async () => (await browser.evaluate<boolean>(`Boolean(${scenes[1].after})`)) || null)
  await browser.pause(300)
  for (const selector of ['[data-portal-telegram-code]', '[data-portal-telegram=waiting] a[href^="https://t.me/"]']) {
    const bottom = await browser.evaluate<number>(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().bottom`)
    if (bottom > 568) failed.push(`${selector} ends at ${bottom} on a screen 568 high`)
  }
  // The faults come last in the output, one a line: a check that shows only the end of a red test shows them.
  if (failed.length) throw Object.assign(new Error(`${failed.length} scenes`), { stack: failed.join('\n') })
})
