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

const root = path.resolve(import.meta.dirname, '..')
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n')
const packs = { en: JSON.parse(read('src/lang/en.json')), km: JSON.parse(read('src/lang/km.json')) }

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
    export const getNotificationSectionItems = async (id) => { window.__loads.push(id); return { id, items: window.__full[id] || [] } }`,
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
  const open = async (language: 'en' | 'km', width: number) => {
    const page = await browser!.newPage({ viewport: { width, height: 700 } })
    page.setDefaultTimeout(4000)
    await page.goto(`http://127.0.0.1:${address.port}/?lang=${language}`)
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
} finally {
  await browser?.close()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
if (failed) process.exitCode = 1
