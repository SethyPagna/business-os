// The Products top row on a phone (owner, 24 Dec 2026): History and Manage are as wide as
// their icon and word, the main button takes the rest, and a word that cannot fit is
// dropped whole. Mounts the real header and History button with the real stylesheet and
// measures the boxes in English (widest common font) and Khmer (the bundled font).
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
const products = read('src/components/products/Products.tsx')

// The History button's classes come from the live call, not from a copy.
const slot = products.match(/<ActionHistoryBar history=\{actionHistory\} className="([^"]+)"(?: labelClassName="([^"]+)")? showLabel t=\{t\} \/>/)
assert.ok(slot, 'cannot find the Products History button in Products.tsx')

const fixture = `
import React from 'react'; import {createRoot} from 'react-dom/client';
import Header from './src/components/products/surfaces/HeaderActions.tsx';
import ActionHistoryBar from './src/components/shared/ActionHistoryBar.tsx';
const packs = ${JSON.stringify({ en: JSON.parse(read('src/lang/en.json')), km: JSON.parse(read('src/lang/km.json')) })};
const query = new URLSearchParams(location.search);
const t = key => packs[query.get('lang')][key] || key;
const history = { undoItems: [], redoItems: [], serverItems: [], undo() {}, redo() {} };
const noop = () => {};
createRoot(document.getElementById('root')).render(
  <div className="px-3"><div className="w-full min-w-0 overflow-x-auto pb-1">
    <Header t={t} onAdd={noop} onManageCats={query.get('manage') === '0' ? undefined : noop}
      historySlot={<ActionHistoryBar history={history} className="${slot[1]}" labelClassName="${slot[2] || ''}" showLabel t={t} />} />
  </div></div>);
`
const built = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'products-top-row-fixture.tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, jsx: 'automatic', logLevel: 'error' })
const bundle = built.outputFiles[0].text
const sources = [fixture, products, read('src/components/products/surfaces/HeaderActions.tsx'), read('src/components/shared/ActionHistoryBar.tsx'), read('src/components/shared/toolbarButtonStyles.ts'), read('src/components/shared/ButtonGuidePopover.tsx'), read('src/components/shared/InfoHint.tsx')].join('\n')
const css = (await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: sources, extension: 'tsx' }] })]).process(read('src/styles/main.css'), { from: path.join(root, 'src/styles/main.css') })).css
const fontDir = path.join(root, 'node_modules/@fontsource/noto-sans-khmer/files')
const fonts = [500, 600].map((weight) => `@font-face{font-family:"Noto Sans Khmer";font-weight:${weight};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(fontDir, `noto-sans-khmer-khmer-${weight}-normal.woff2`)).toString('base64')}) format("woff2")}`).join('')
const server = http.createServer((request, response) => {
  response.setHeader('cache-control', 'no-store')
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'text/javascript'); response.end(bundle); return }
  response.setHeader('content-type', 'text/html; charset=utf-8')
  const language = new URL(request.url || '/', 'http://fixture').searchParams.get('lang') || 'en'
  const family = language === 'km' ? '' : ':root{--ui-font-family:Arial,sans-serif}'
  response.end(`<!doctype html><html lang="${language}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}${fonts}${family}</style></head><body class="lang-${language}"><div id="root"></div><script src="/fixture.js"></script></body></html>`)
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(fs.existsSync)

// [width, History word shown, Manage word shown]
const EXPECTED: Record<string, [number, boolean, boolean][]> = {
  en: [[300, false, false], [320, true, false], [360, true, true], [390, true, true], [412, true, true]],
  km: [[300, true, false], [320, true, true], [360, true, true], [390, true, true], [412, true, true]],
}

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let failed = 0
try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  for (const language of ['en', 'km']) for (const [width, historyWord, manageWord] of EXPECTED[language]) for (const manage of [1, 0]) {
    const page = await browser.newPage({ viewport: { width, height: 700 } })
    try {
      await page.goto(`http://127.0.0.1:${address.port}/?lang=${language}&manage=${manage}`)
      await page.locator('button.btn-primary').waitFor({ timeout: 5000 })
      await page.evaluate(() => document.fonts.ready)
      const row = await page.evaluate(() => {
        const primary = document.querySelector('button.btn-primary')!
        const container = primary.parentElement!
        const boxes = Array.from(container.children).map((el) => el.getBoundingClientRect())
        const buttons = Array.from(container.querySelectorAll('button.btn-primary, button.btn-secondary')).map((button) => {
          const word = button.querySelector('span:not([data-pending-review])')
          const rect = button.getBoundingClientRect()
          return {
            name: button.getAttribute('aria-label'),
            title: button.getAttribute('title'),
            width: rect.width,
            height: rect.height,
            word: word ? getComputedStyle(word).display !== 'none' : false,
            cut: word ? word.scrollWidth > word.clientWidth || button.scrollWidth > button.clientWidth : false,
            sliders: Boolean(button.querySelector('svg.lucide-settings2')),
          }
        })
        return {
          buttons,
          gaps: boxes.slice(1).map((box, i) => box.left - boxes[i].right),
          unusedRight: container.getBoundingClientRect().right - boxes[boxes.length - 1].right,
          overflow: container.scrollWidth - container.clientWidth,
        }
      })
      const at = `${language} ${width}px manage=${manage}`
      assert.equal(row.overflow, 0, `${at}: the row fits without scrolling`)
      assert.ok(row.gaps.every((gap) => gap >= 5.5 && gap <= 6.5), `${at}: one even gap, nothing touching ${row.gaps}`)
      assert.ok(Math.abs(row.unusedRight) < 1, `${at}: the main button takes the rest of the row (${row.unusedRight})`)
      assert.ok(row.buttons.every((button) => !button.cut && button.name && button.title && button.height >= 39.5), `${at}: named, nothing cut ${JSON.stringify(row.buttons)}`)
      const [historyButton] = row.buttons
      const primary = row.buttons[row.buttons.length - 1]
      assert.equal(historyButton.word, historyWord, `${at}: History word`)
      assert.ok(historyButton.width < 90, `${at}: History is as wide as its content (${historyButton.width})`)
      assert.equal(primary.word, true, `${at}: the main button keeps its word`)
      if (manage) {
        assert.equal(row.buttons.length, 3)
        assert.equal(row.buttons[1].word, manageWord, `${at}: Manage word`)
        assert.equal(row.buttons[1].sliders, true, `${at}: Manage keeps the sliders icon`)
        assert.ok(row.buttons[1].width < 92, `${at}: Manage is as wide as its content (${row.buttons[1].width})`)
      } else assert.equal(row.buttons.length, 2, `${at}: no Manage, no empty box`)
      console.log(`PASS ${at}: ${row.buttons.map((button) => Math.round(button.width * 10) / 10).join(' + ')}`)
    } catch (error) { failed++; console.error(`FAIL ${language} ${width}px manage=${manage}`, error instanceof Error ? error.message : error) }
    await page.close()
  }
} finally {
  await browser?.close()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
if (failed) process.exitCode = 1
