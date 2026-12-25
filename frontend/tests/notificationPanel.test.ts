// The Notifications panel (owner, 24 Dec 2026), mounted with stubbed reads and measured on a phone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { build } from 'esbuild'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import tailwindConfig from '../tailwind.config.ts'
import { chromium } from '@playwright/test'
import { chipIdOfKind, NOTIFICATION_KIND_CHIPS } from '../src/components/shared/notificationKinds.ts'

const root = path.resolve(import.meta.dirname, '..')
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n')
const packs = { en: JSON.parse(read('src/lang/en.json')), km: JSON.parse(read('src/lang/km.json')) }

// Every kind the Worker can send has a chip, named in both packs.
const worker = read('../cloudflare/src/routes/notifications.ts')
const workerKinds = [...worker.matchAll(/kind: (?:daysLeft < 0 \? )?'([a-z_]+)'(?: : '([a-z_]+)')?,/g)].flatMap((match) => [match[1], match[2]]).filter((kind) => kind && kind.includes('_') && !['sales', 'returns', 'submissions', 'adjustments'].includes(kind))
assert.ok(workerKinds.length >= 15, `found the Worker kinds ${workerKinds}`)
for (const kind of [...workerKinds, 'import_job']) assert.ok(chipIdOfKind(kind as string), `${kind} has a filter chip`)
for (const chip of NOTIFICATION_KIND_CHIPS) if (chip.labelKey) for (const pack of Object.values(packs)) assert.ok(pack[chip.labelKey], `${chip.labelKey} is in both packs`)

const stubs: Record<string, string> = {
  'AppContextCore': `
    const packs = ${JSON.stringify(packs)}
    const lang = new URLSearchParams(location.search).get('lang') || 'en'
    const app = { t: (key) => packs[lang][key] || key, navigateTo() {}, notify() {}, saveSettings: async () => ({}), settings: {}, user: { id: 1 } }
    export const useApp = () => app
    export const useSync = () => ({ syncChannel: null })
    export const FALLBACK_APP_CONTEXT = app`,
  'api/notificationSummary': `
    window.__loads = []
    export const getNotificationSummary = async () => window.__summary
    export const getNotificationSectionItems = async (id) => {
      window.__loads.push(id)
      const query = new URLSearchParams(location.search)
      if (query.get('fail')) throw new Error('offline')
      if (query.get('slow')) await new Promise((resolve) => setTimeout(resolve, 2500))
      return { id, items: window.__full[id] || [] }
    }`,
  'importJobsTransport': `export const listImportJobs = async () => []`,
  'ImportReportModal': `export default function ImportReportModal() { return null }`,
}

const fixture = `
import React from 'react'; import {createRoot} from 'react-dom/client';
import NotificationCenter from './src/components/shared/NotificationCenter.tsx';
const item = (id, kind, tone, extra) => ({ id, kind, tone, label: id, meta: id, ...extra })
const out = Array.from({ length: 50 }, (_, i) => item('out-' + i, 'inventory_out_of_stock', 'danger'))
const low = Array.from({ length: 3 }, (_, i) => item('low-' + i, 'inventory_low_stock', 'warning'))
window.__full = { inventory: [...out, ...low] }
window.__summary = { unreadCount: 4850, generatedAt: '2026-12-24T07:47:00.000Z', preferences: {}, sections: [
  { id: 'inventory', label: 'Inventory', count: 4845, summary: '4842 out of stock • 3 low stock', truncated: true, items: out },
  { id: 'expiry', label: 'Product expiry', count: 1, items: [item('expiry-1', 'product_expiring', 'warning')] },
  { id: 'sales', label: 'Sales', count: 2, items: [item('pay-1', 'sales_awaiting_payment', 'warning'), item('delivery-1', 'sales_awaiting_delivery', 'info')] },
  { id: 'system', label: 'System', count: 1, items: [item('system-drive-sync', 'system_drive_sync_connect', 'warning')] },
  { id: 'supplier_credit', label: 'Supplier credit', count: 1, items: [item('supplier-credit-1', 'supplier_credit_overdue', 'danger')] },
] }
if (new URLSearchParams(location.search).get('loyalty')) window.__summary.sections.push({ id: 'loyalty', label: 'Loyalty', count: 1, items: [item('loyalty-1', 'loyalty_points_balance', 'success')] })
// The Worker's full list stops at 5,000 rows, out-of-stock first: a bigger shop's list can hold no low row at all.
if (new URLSearchParams(location.search).get('cut')) { window.__summary.sections[0].count = 6000; window.__full = { inventory: out } }
if (new URLSearchParams(location.search).get('one')) window.__summary.unreadCount = 1
createRoot(document.getElementById('root')).render(<NotificationCenter />);
`
const built = await build({
  stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'notification-panel-fixture.tsx' },
  bundle: true, format: 'iife', platform: 'browser', write: false, jsx: 'automatic', logLevel: 'error',
  loader: { '.css': 'empty' },
  plugins: [{ name: 'stubs', setup(api) {
    api.onResolve({ filter: new RegExp(Object.keys(stubs).join('|')) }, (args) => ({ path: Object.keys(stubs).find((key) => args.path.includes(key)), namespace: 'stub' }))
    api.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: stubs[args.path], loader: 'js' }))
  } }],
})
const bundle = built.outputFiles[0].text
const sources = ['NotificationCenter.tsx', 'AppSelect.tsx', 'PaginationControls.tsx', 'kit/ChipRail.tsx'].map((name) => read(`src/components/shared/${name}`)).join('\n')
const css = (await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: sources, extension: 'tsx' }] })]).process(read('src/styles/main.css'), { from: path.join(root, 'src/styles/main.css') })).css
const fontDir = path.join(root, 'node_modules/@fontsource/noto-sans-khmer/files')
const fonts = [500, 600].map((weight) => `@font-face{font-family:"Noto Sans Khmer";font-weight:${weight};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(fontDir, `noto-sans-khmer-khmer-${weight}-normal.woff2`)).toString('base64')}) format("woff2")}`).join('')
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store')
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'text/javascript; charset=utf-8'); response.end(bundle); return }
  response.setHeader('content-type', 'text/html; charset=utf-8')
  const language = new URL(request.url || '/', 'http://fixture').searchParams.get('lang') || 'en'
  response.end(`<!doctype html><html lang="${language}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}${fonts}</style></head><body class="lang-${language}"><div id="root"></div><script src="/fixture.js"></script></body></html>`)
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(fs.existsSync)
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let failed = 0
const check = async (name: string, run: () => Promise<void>) => {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed++; console.error(`FAIL ${name}`, error instanceof Error ? error.message : error) }
}
try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  const open = async (language: 'en' | 'km', width: number, extra = '') => {
    const page = await browser!.newPage({ viewport: { width, height: 700 } })
    page.setDefaultTimeout(4000)
    await page.goto(`http://127.0.0.1:${address.port}/?lang=${language}${extra}`)
    await page.getByRole('button', { name: packs[language].notifications }).click()
    await page.locator('[data-notification-item-id]').first().waitFor()
    return page
  }

  for (const language of ['en', 'km'] as const) for (const width of [320, 390]) await check(`header ${language} ${width}px`, async () => {
    const page = await open(language, width)
    const settings = page.getByRole('button', { name: packs[language].settings, exact: true })
    assert.equal((await settings.innerText()).trim(), '', 'the settings button is an icon with no word')
    assert.equal(await settings.getAttribute('title'), packs[language].settings)
    assert.equal(await settings.locator('svg.lucide-settings').count(), 1, 'the plain gear, not the sliders')
    const box = (await settings.boundingBox())!
    assert.ok(box.width >= 32 && box.height >= 32, `at least 32px square ${JSON.stringify(box)}`)
    const row = page.locator('[data-notification-status]')
    const parts = await row.evaluate((element) => Array.from(element.children).map((child) => ({
      text: (child as HTMLElement).innerText.trim(), top: child.getBoundingClientRect().top, height: child.getBoundingClientRect().height,
    })))
    assert.equal(parts.length, 2)
    assert.equal(parts[0].text, `${packs[language].notification_active_count.replace('{count}', '4850')} ·`)
    assert.ok(parts[1].text.length > 0 && !parts[1].text.startsWith('·'))
    assert.ok(Math.abs(parts[0].top - parts[1].top) < 6, `count and time share one row ${JSON.stringify(parts)}`)
    assert.equal(await row.getByRole('button', { name: packs[language].refresh }).count(), 1)
    await page.close()
  })

  for (const language of ['en', 'km'] as const) await check(`no rows-per-page box ${language}`, async () => {
    const page = await open(language, 390)
    const panel = page.locator('[data-notification-filters]').locator('xpath=ancestor::div[contains(@class,"fixed")][1]')
    const words = (await panel.innerText()).toLowerCase()
    assert.ok(words.includes(packs[language].notifications.toLowerCase()), 'the whole panel was read')
    assert.ok(!words.includes(packs[language].per_page.toLowerCase()), 'no "per page"')
    assert.equal(await panel.getByRole('button', { name: packs[language].per_page }).count(), 0)
    assert.equal(await page.locator('[data-notification-item-id^="out-"]').count(), 20, 'the size stays 20')
    await page.close()
  })

  const loads = (page: Awaited<ReturnType<typeof open>>) =>page.evaluate(() => (window as unknown as { __loads: string[] }).__loads)
  const chipNames = (page: Awaited<ReturnType<typeof open>>) => page.locator('[data-notification-filters] button').allInnerTexts()
  const status = (language: 'en' | 'km', key: string) => packs[language][key].replace(/^[^\p{L}]+/u, '')
  const names = (language: 'en' | 'km') => [
    packs[language].all, packs[language].out_of_stock, packs[language].low_stock, packs[language].expiring_soon,
    status(language, 'status_awaiting_payment'), status(language, 'status_awaiting_delivery'),
    packs[language].notification_drive_off, packs[language].notification_kind_supplier_overdue,
  ]

  for (const language of ['en', 'km'] as const) await check(`kind chips ${language}: names, order, one scrolling row of rectangles`, async () => {
    const page = await open(language, 320)
    assert.deepEqual(await chipNames(page), names(language), 'one chip per kind with alerts, in the sections order; low stock is known although unsent')
    const rail = page.locator('[data-notification-filters]')
    assert.equal(await rail.getAttribute('role'), 'group')
    assert.equal(await rail.getAttribute('aria-label'), packs[language].filter)
    const shape = await rail.evaluate((element) => {
      const chips = Array.from(element.querySelectorAll('button'))
      return {
        tops: new Set(chips.map((chip) => Math.round(chip.getBoundingClientRect().top))).size,
        radius: Math.max(...chips.map((chip) => parseFloat(getComputedStyle(chip).borderTopLeftRadius))),
        scrolls: element.scrollWidth > element.clientWidth,
        pressed: chips.map((chip) => chip.getAttribute('aria-pressed')),
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
      }
    })
    assert.equal(shape.tops, 1, 'never wraps')
    assert.ok(shape.radius <= 8, `rectangles, not pills (${shape.radius})`)
    assert.equal(shape.scrolls, true)
    assert.equal(shape.pageOverflow, false)
    assert.deepEqual(shape.pressed, ['true', ...Array(shape.pressed.length - 1).fill('false')])
    const last = rail.locator('button').last()
    await last.click()
    assert.equal(await last.getAttribute('aria-pressed'), 'true')
    const inView = await rail.evaluate((element) => {
      const chosen = element.querySelector('[aria-pressed="true"]')!.getBoundingClientRect()
      const box = element.getBoundingClientRect()
      return chosen.left >= box.left - 1 && chosen.right <= box.right + 1
    })
    assert.equal(inView, true, 'the chosen chip is scrolled into view')
    await page.close()
  })

  await check('a kind loads only the section that owns it', async () => {
    for (const [chip, expected, rows] of [
      ['status_awaiting_payment', [], ['pay-1']],
      ['expiring_soon', [], ['expiry-1']],
      ['low_stock', ['inventory'], ['low-0', 'low-1', 'low-2']],
    ] as const) {
      const page = await open('en', 390)
      await page.locator('[data-notification-filters]').getByRole('button', { name: status('en', chip), exact: true }).click()
      await page.locator(`[data-notification-item-id="${rows[0]}"]`).waitFor()
      await page.waitForTimeout(150)
      assert.deepEqual(await loads(page), expected, `${chip} section loads`)
      assert.deepEqual(await page.locator('[data-notification-item-id]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-notification-item-id'))), rows)
      await page.close()
    }
  })

  await check('choosing a chip unfolds its section', async () => {
    const page = await open('en', 390, '&loyalty=1')
    const chips = page.locator('[data-notification-filters]')
    assert.equal(await page.locator('[data-notification-item-id="loyalty-1"]').count(), 0, 'Loyalty starts folded')
    await chips.getByRole('button', { name: packs.en.loyalty_points, exact: true }).click()
    await page.locator('[data-notification-item-id="loyalty-1"]').waitFor()
    await chips.getByRole('button', { name: packs.en.all, exact: true }).click()
    await page.getByRole('button', { name: /^1\s*Product expiry/ }).click()
    assert.equal(await page.locator('[data-notification-item-id="expiry-1"]').count(), 0, 'folded by hand')
    await chips.getByRole('button', { name: packs.en.expiring_soon, exact: true }).click()
    await page.locator('[data-notification-item-id="expiry-1"]').waitFor()
    await page.close()
  })

  await check('a chip stays when the server cuts the full list short', async () => {
    const page = await open('en', 390, '&cut=1')
    const chip = page.locator('[data-notification-filters]').getByRole('button', { name: packs.en.low_stock, exact: true })
    await chip.click()
    await page.waitForTimeout(300)
    assert.deepEqual(await loads(page), ['inventory'])
    assert.equal(await chip.count(), 1, 'the chip is still there')
    assert.equal(await chip.getAttribute('aria-pressed'), 'true', 'and still chosen')
    await page.close()
  })

  for (const [language, words] of [['en', '1 alert'], ['km', '1 ការជូនដំណឹង']] as const) await check(`a count of one ${language}`, async () => {
    const page = await open(language, 390, '&one=1')
    assert.equal((await page.locator('[data-notification-status] > span').first().innerText()).trim(), `${words} ·`)
    await page.close()
  })

  const inventorySection = (page: Awaited<ReturnType<typeof open>>) => page.locator('section').filter({ hasText: packs.en.notification_inventory })
  const chip = (page: Awaited<ReturnType<typeof open>>, name: string) => page.locator('[data-notification-filters]').getByRole('button', { name, exact: true })

  await check('a section loading its full list says so, and a chip already left shows no heading', async () => {
    const page = await open('en', 390, '&slow=1')
    await chip(page, packs.en.low_stock).click()
    await inventorySection(page).getByText(packs.en.loading_notifications).waitFor({ timeout: 1000 })
    await chip(page, packs.en.expiring_soon).click()
    await page.locator('[data-notification-item-id="expiry-1"]').waitFor({ timeout: 1000 })
    assert.equal(await inventorySection(page).count(), 0, 'no heading left over from the other chip')
    await chip(page, packs.en.low_stock).click()
    await page.locator('[data-notification-item-id="low-0"]').waitFor()
    assert.equal(await inventorySection(page).getByText(packs.en.loading_notifications).count(), 0)
    await page.close()
  })

  await check('a failed full list does not claim there is nothing', async () => {
    const page = await open('en', 390, '&fail=1')
    await chip(page, packs.en.low_stock).click()
    await page.waitForTimeout(400)
    assert.deepEqual(await loads(page), ['inventory'])
    assert.equal(await page.getByText(packs.en.no_active_notifications).count(), 0)
    await page.close()
  })

  await check('search still loads the rest of every cut-short section', async () => {
    const page = await open('en', 390)
    await page.getByRole('searchbox').fill('low-2')
    await page.locator('[data-notification-item-id="low-2"]').waitFor()
    assert.deepEqual(await loads(page), ['inventory'])
    await page.close()
  })

  await check('a kind that disappears on refresh falls back to All', async () => {
    const page = await open('en', 390)
    await page.locator('[data-notification-filters]').getByRole('button', { name: packs.en.expiring_soon, exact: true }).click()
    await page.evaluate(() => {
      const summary = (window as unknown as { __summary: { sections: { id: string }[] } }).__summary
      summary.sections = summary.sections.filter((section) => section.id !== 'expiry')
    })
    await page.getByRole('button', { name: packs.en.refresh }).click()
    await page.locator('[data-notification-item-id="pay-1"]').waitFor()
    assert.equal(await page.locator('[data-notification-filters] button').first().getAttribute('aria-pressed'), 'true')
    assert.equal((await chipNames(page)).includes(packs.en.expiring_soon), false)
    await page.close()
  })
} finally {
  await browser?.close()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
if (failed) process.exitCode = 1
