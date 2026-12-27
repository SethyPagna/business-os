import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Owner, 24 Nov 2026: "the page is being blocked by top bar etc". The red write-error bar was `fixed` at top-16 (md:top-14)
// over the first row of every page until dismissed. It now sits in the flow of <main> beside D1LimitBanner and
// ReadBudgetBanner, so the page starts below it. Dismiss, "View details" (permission-gated) and presentWriteError stay.
// The one exception, the old-app bar over an open dialog, is pinned in writeErrorPresentation.test.ts.

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

let failed = 0
function runTest(name: string, fn: () => void): void {
  try { fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const bannerFn = (source: string): string => {
  const start = source.indexOf('function SyncErrorBanner(')
  assert.ok(start > 0, 'SyncErrorBanner is defined')
  return source.slice(start, source.indexOf('\n}\n', start))
}
// Two literal class strings, so the build sees both: the old-app bar's and every other save error's.
const rootClasses = (fn: string): { oldApp: string; ordinary: string } => {
  const match = fn.match(/const bar = \(\s*<div className=\{presentation\.restart \? '([^']*)' : '([^']*)'\}/)
  assert.ok(match, 'the banner has a root div with two literal classes, chosen by presentation.restart')
  return { oldApp: match[1], ordinary: match[2] }
}
const layerOf = (cls: string): number => Number(/(?:^| )z-\[(\d+)\](?: |$)/.exec(cls)?.[1])
const mainBlock = (source: string): string => {
  const start = source.indexOf('<main\n')
  assert.ok(start > 0, '<main> found')
  return source.slice(start, source.indexOf('</main>', start))
}

runTest('the bar is not positioned over the page: no fixed, no top offset', () => {
  for (const literal of Object.values(rootClasses(bannerFn(app)))) {
    const cls = literal.split(/\s+/)
    assert.equal(cls.includes('fixed'), false, 'not fixed')
    assert.equal(cls.some((c) => /^(md:)?top-/.test(c)), false, 'no top offset')
    assert.ok(cls.includes('relative'), 'relative so its z-index still holds')
    assert.ok(cls.includes('shrink-0'), 'a flex child that is never squeezed')
  }
})

// Raised, it would cover the close button of a report detail panel (1020) and of other panels on a PC.
runTest('an ordinary save error stays at layer 200', () => {
  assert.equal(layerOf(rootClasses(bannerFn(app)).ordinary), 200)
})

// After a sale without an answer the bar stands there when the receipt opens; on a phone it lay over the receipt's Back button and over the line on how the sale was saved.
runTest('the receipt window of the till is above an ordinary save error', () => {
  const pos = readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const layer = /\{receiptQueue\.length > 0 \? \(\s*<div [^\n]*?className="fixed inset-0[^"\n]*? z-\[?(\d+)\]?[ "]/.exec(pos)?.[1]
  assert.ok(Number(layer) > layerOf(rootClasses(bannerFn(app)).ordinary), `the receipt window stands at ${layer}`)
})

// On a phone the import tracker, the bell panel and the notes float open near the top, right where the bar is.
runTest('the old-app bar is above the three floating panels and below every window', () => {
  const layer = layerOf(rootClasses(bannerFn(app)).oldApp)
  assert.equal(layer, 1030)
  const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
  for (const file of ['components/shared/BackgroundImportTracker.tsx', 'components/shared/NotificationCenter.tsx', 'components/shared/NotesWidget.tsx']) {
    const floats = [...read(file).matchAll(/className=[^\n]*?\bfixed\b[^\n]*?\bz-\[(\d+)\]/g)].map((match) => Number(match[1]))
    assert.ok(floats.length > 0, `${file}: its floating layer is found`)
    assert.ok(layer > Math.max(...floats), `the bar (${layer}) is above ${file} (${Math.max(...floats)})`)
  }
  // The lowest full-screen window layer (the Dashboard's, 1040); over one the bar leaves <main> for the top of the screen anyway.
  assert.ok(layer < Number(/\bfixed inset-0[^\n]*?\bz-\[(1040)\]/.exec(read('components/dashboard/Dashboard.tsx'))?.[1]), 'still below the windows')
})

runTest('the bar is rendered inside <main>, right after the two other in-flow banners, and nowhere else', () => {
  const main = mainBlock(app)
  assert.match(main, /<ReadBudgetBanner \/>\s*<SyncErrorBanner\b/, 'after ReadBudgetBanner')
  assert.equal((app.match(/<SyncErrorBanner\b/g) ?? []).length, 1, 'one render site')
  assert.equal((main.match(/<SyncErrorBanner\b/g) ?? []).length, 1, 'inside <main>')
})

runTest('what the bar offered is intact: dismiss, permission-gated details, the shared wording', () => {
  const fn = bannerFn(app)
  assert.match(fn, /presentWriteError\(error, t\)/)
  assert.match(fn, /const canViewDetails = canAccessPage\('server'\)/)
  assert.match(fn, /canViewDetails \? \(\s*<button onClick=\{onGoToServer\}/)
  assert.match(fn, /onClick=\{onDismiss\}/)
  assert.match(fn, /aria-label=\{t\('close'\)/)
  assert.match(app, /onDismiss=\{clearSyncError\}/)
  assert.match(app, /clearSyncError\(\)\s*navigateTo\('server'\)/)
})

runTest('the phone <main> keeps its padding under the fixed header', () => {
  const main = mainBlock(app)
  assert.match(main, /mobileHeaderVisible \? \(appUpdate \? 'pt-16' : 'pt-\[calc\(4rem\+env\(safe-area-inset-top\)\)\]'\)/)
})

runTest('mutant: the old fixed class is caught', () => {
  const old = 'fixed left-0 right-0 top-16 z-[200] bg-red-600 text-white px-4 py-2.5 flex items-start gap-3 shadow-lg md:top-14'
  const mutated = app.replace(/(function SyncErrorBanner[\s\S]*?const bar = \(\s*<div className=\{presentation\.restart \? )'[^']*' : '[^']*'/, `$1'${old}' : '${old}'`)
  assert.ok(rootClasses(bannerFn(mutated)).ordinary.split(/\s+/).includes('fixed'), 'the mutant is the old class, which the first test rejects')
})

runTest('mutant: moving the render back outside <main> is caught', () => {
  const mutated = app.replace(/<ReadBudgetBanner \/>\s*<SyncErrorBanner\b/, '<ReadBudgetBanner />\n<SyncErrorBannerX')
  assert.doesNotMatch(mainBlock(mutated), /<ReadBudgetBanner \/>\s*<SyncErrorBanner\b/)
})

if (failed > 0) { console.error(`${failed} failed`); process.exit(1) }
console.log('syncErrorBannerInFlow: all passed')
