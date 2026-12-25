// The phone product card (owner, 24 Dec 2026: "so many empty spaces at the right side ...
// why do we push it to second row"): the yellow count badge keeps the first line's corner
// only, so the second line of a long name runs under it.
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

const card = products.slice(products.indexOf('function ProductMobileCardComponent'), products.indexOf('const ProductMobileCard = memo'))
const badge = card.match(/const countBadge = batchCount > 0 \? \(\s*<span className="([^"]+)">\s*<span\s+className="([^"]+)"/)
const capStyle = products.match(/const CORNER_NAME_STYLE = (\{[^}]+\})/)
assert.ok(badge && capStyle && card.includes('<ProductNameRail name={productName} corner={countBadge} style={countBadge ? CORNER_NAME_STYLE : undefined} />'),'the phone card hands its count badge to the name, not to a column beside it')

const fixture = `
import React from 'react'; import {createRoot} from 'react-dom/client';
import ProductNameRail from './src/components/shared/ProductNameRail.tsx';
const names = { long: 'A to Z of the body and face oil for dry skin at night or by day in a big tub of 400 ml for all of us to use at home or on a trip', short: 'Soap', km: 'ក ខ គ ឃ ង '.repeat(12) };
const query = new URLSearchParams(location.search);
const name = names[query.get('name')];
createRoot(document.getElementById('root')).render(
  <div style={{ width: 250 }} data-box>
    <div className="min-w-0 text-sm font-semibold"><ProductNameRail name={name} style={${capStyle[1]}} corner={<span className="${badge[1]}"><span className="${badge[2]}" data-badge>12</span></span>} /></div>
    <div data-next>next</div>
  </div>);
`
const built = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'product-name-corner-fixture.tsx' }, bundle: true, format: 'iife', platform: 'browser', write: false, jsx: 'automatic', logLevel: 'error' })
const bundle = built.outputFiles[0].text
const css = (await postcss([tailwindcss({ ...tailwindConfig, content: [{ raw: fixture + read('src/components/shared/ProductNameRail.tsx'), extension: 'tsx' }] })]).process(read('src/styles/main.css'), { from: path.join(root, 'src/styles/main.css') })).css
const server = http.createServer((request, response) => {
  if (request.url === '/fixture.js') { response.setHeader('content-type', 'text/javascript'); response.end(bundle); return }
  response.setHeader('content-type', 'text/html; charset=utf-8')
  const language = new URL(request.url || '/', 'http://fixture').searchParams.get('lang') || 'en'
  response.end(`<!doctype html><html lang="${language}"><head><style>${css}</style></head><body class="lang-${language}"><div id="root"></div><script src="/fixture.js"></script></body></html>`)
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(fs.existsSync)
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } })
  for (const [language, name] of [['en', 'long'], ['km', 'km'], ['en', 'short']]) {
    await page.goto(`http://127.0.0.1:${address.port}/?lang=${language}&name=${name}`)
    await page.locator('.product-name-rail').waitFor()
    const shape = await page.evaluate(() => {
      const rail = document.querySelector('.product-name-rail')!
      const range = document.createRange()
      range.selectNodeContents(Array.from(rail.childNodes).find((node) => node.nodeType === 3)!)
      const lineHeight = parseFloat(getComputedStyle(rail).lineHeight)
      const top = rail.getBoundingClientRect().top
      const right = rail.getBoundingClientRect().left
      const lines: number[] = []
      for (const rect of Array.from(range.getClientRects())) {
        const line = Math.floor((rect.top + rect.height / 2 - top) / lineHeight)
        lines[line] = Math.max(lines[line] || 0, rect.right - right)
      }
      const badgeBox = document.querySelector('[data-badge]')!.getBoundingClientRect()
      return {
        lineHeight,
        height: rail.getBoundingClientRect().height,
        lines: lines.slice(0, 2),
        badgeLeft: badgeBox.left - right,
        badgeRight: badgeBox.right - right,
        badgeBottom: badgeBox.bottom - top,
      }
    })
    assert.ok(Math.abs(shape.badgeRight - 250) < 1, `${name}: the badge sits in the top right corner ${JSON.stringify(shape)}`)
    assert.ok(shape.badgeBottom <= shape.lineHeight + 0.5, `${name}: the badge is inside the first line only ${JSON.stringify(shape)}`)
    assert.ok(shape.lines[0] <= shape.badgeLeft + 1, `${name}: the first line stops before the badge ${JSON.stringify(shape)}`)
    assert.ok(shape.height <= 2 * shape.lineHeight + 0.5, `${name}: at most two lines ${JSON.stringify(shape)}`)
    if (name !== 'short') assert.ok(shape.lines[1] > shape.badgeLeft + 1, `${name}: the second line runs under the badge ${JSON.stringify(shape)}`)
    else assert.ok(shape.height <= shape.lineHeight + 0.5, `a one-line name stays one line ${JSON.stringify(shape)}`)
    console.log(`PASS ${language} ${name}: ${JSON.stringify(shape)}`)
  }
} finally {
  await browser?.close()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
