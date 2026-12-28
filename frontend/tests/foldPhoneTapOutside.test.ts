// The kit's sheet on a phone, pressed for real: a tap beside it closes it and presses nothing under it. Closing when the touch STARTED let the tap's click open whatever row was under
// the finger (review of the Tasks page, 25 Dec 2026). Run: node tests/foldPhoneTapOutside.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from '@playwright/test'
import { createServer, transformWithEsbuild } from 'vite'

const root = path.resolve(import.meta.dirname, '..')
const fixture = String.raw`
import React, { useState } from 'react'; import { createRoot } from 'react-dom/client';
import Fold from '/src/components/shared/kit/Fold.tsx';
import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx';
import '/src/styles/main.css';
window.__clicks = [];
function Fixture() {
  const [open, setOpen] = useState(null);
  return <AppContext.Provider value={{ ...FALLBACK_APP_CONTEXT, t: (key) => key }}>
    <main>{Array.from({ length: 12 }, (_, i) => <button key={i} type="button" data-row={i} style={{ display: 'block', width: '100%', height: 60 }} onClick={() => { window.__clicks.push(i); setOpen(i) }}>row {i}</button>)}</main>
    <Fold open={open !== null} onClose={() => setOpen(null)} title={'sheet ' + open}><div style={{ height: 320 }}>body<br />
      <button type="button" data-go onClick={() => { setOpen(null); window.history.pushState({}, '', '/fold-tap?gone=1') }}>go</button>
    </div></Fold>
  </AppContext.Provider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`
const server = await createServer({
  root, cacheDir: path.join(root, '.vite-lane-cache/fixtures/fold-tap'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 },
  plugins: [{
    name: 'fold-tap-fixture', enforce: 'pre',
    resolveId: (id) => id === 'virtual:fold-tap' ? '\0fold-tap' : null,
    async load(id) { return id === '\0fold-tap' ? (await transformWithEsbuild(fixture, 'fold-tap.tsx', { loader: 'tsx', jsx: 'automatic' })).code : null },
    configureServer(app) {
      app.middlewares.use('/fold-tap', async (_request, response) => {
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end(await app.transformIndexHtml('/fold-tap', '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/virtual:fold-tap"></script></body></html>'))
      })
    },
  }],
})
await server.listen()
const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((candidate) => fs.existsSync(candidate))
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
try {
  const page = await browser.newPage({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  // The first visit can reload the page while the packages are still being prepared, and on a busy machine it does not finish: the next one goes on from what is ready.
  const address = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}/fold-tap`
  for (let load = 1; ; load += 1) {
    try { await page.goto(address, { waitUntil: 'networkidle', timeout: 60_000 }); break } catch (error) {
      if (load === 8) throw error
      console.warn(`load ${load} was not ready in time: ${await page.evaluate(() => `${performance.getEntriesByType('resource').length} files, page drawn: ${Boolean(document.querySelector('[data-row]'))}`)}`)
    }
  }
  const clicks = () => page.evaluate(() => (window as unknown as { __clicks: number[] }).__clicks)
  const sheet = page.getByRole('dialog')
  await page.locator('[data-row="9"]').tap()
  await sheet.waitFor()
  const row = (await page.locator('[data-row="1"]').boundingBox())!
  const point = { x: 40, y: Math.round(row.y + row.height / 2) }
  assert.ok(point.y < (await sheet.boundingBox())!.y, 'row 1 is beside the sheet')

  await page.touchscreen.tap(point.x, point.y)
  await sheet.waitFor({ state: 'hidden' })
  await page.waitForTimeout(400)
  assert.deepEqual(await clicks(), [9], 'the tap closed the sheet and row 1 got no click')
  assert.equal(await sheet.count(), 0, 'no other sheet opened')

  // Control: the same tap with no sheet up presses the row, so the silence above is the sheet's doing.
  await page.touchscreen.tap(point.x, point.y)
  await sheet.waitFor()
  assert.deepEqual(await clicks(), [9, 1], 'the next tap presses the row')

  // A tap inside the sheet leaves it open, and its X still closes it.
  await page.getByText('body').tap()
  await page.waitForTimeout(200)
  assert.equal(await sheet.count(), 1, 'a tap inside the sheet does not close it')
  await sheet.getByRole('button', { name: /close/i }).tap()
  await sheet.waitFor({ state: 'hidden' })
  assert.deepEqual(await clicks(), [9, 1], 'closing by the X presses nothing either')
  await page.waitForTimeout(200)
  const marked = () => page.evaluate(() => Boolean((window.history.state as { __businessOsFold?: boolean } | null)?.__businessOsFold))
  assert.equal(await marked(), false, "closing by the X takes the sheet's own history entry away")

  // A button in the sheet that closes it and opens another page stays on that page: stepping back then would undo it.
  await page.locator('[data-row="1"]').tap()
  await sheet.waitFor()
  await page.locator('[data-go]').tap()
  await sheet.waitFor({ state: 'hidden' })
  await page.waitForTimeout(400)
  assert.equal(new URL(page.url()).search, '?gone=1', 'the page the button opened is still the one shown')
  assert.deepEqual(errors, [])
  console.log('PASS fold phone tap outside: the sheet closes and nothing under it is pressed')
} finally {
  await browser.close()
  await server.close()
}
