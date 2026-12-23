import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Owner A167/A169: errors and notices use the shared look (never red text, never a yellow slab) and each entry bar is one line.

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

let failed = 0
function runTest(name: string, fn: () => void): void {
  try { fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const between = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `missing ${start}`)
  const to = source.indexOf(end, from + start.length)
  return source.slice(from, to < 0 ? source.length : to)
}
const whole = (path: string): string => read(path)
const fn = (path: string, name: string): string => between(read(path), `function ${name}(`, '\n}\n')

const app = 'App.tsx'
const surfaces: Array<[string, string]> = [
  ['sync error bar', fn(app, 'SyncErrorBanner')],
  ['offline bar', fn(app, 'OfflineModeBanner')],
  ['toast stack', between(read(app), 'function Notification(', 'createPortal(node')],
  ['update bar', whole('components/shared/AppUpdateBanner.tsx')],
  ['daily limit bar', whole('components/server/D1LimitBanner.tsx')],
  ['read budget bar', whole('components/server/ReadBudgetBanner.tsx')],
  ['saving blocked note', between(read('components/shared/SavingBlockedNote.tsx'), 'export default function SavingBlockedNote(', '\n}\n')],
  ['pending outcome notice', whole('components/shared/PendingOutcomeNotice.tsx')],
  ['staff install bar', between(read('components/shared/InstallPromptBand.tsx'), "{staffApp ? <span", ' : (')],
  ['forced password change', whole('components/auth/ForcedPasswordChange.tsx')],
]
const login = whole('components/auth/Login.tsx')

const RED_OR_YELLOW = /\b(?:text|bg|border)-(?:red|rose|amber|yellow)-\d{2,3}/
const usesShared = (source: string): boolean => /\bui-(?:notice|error)/.test(source) || /getNotificationColor\(/.test(source)
const redOrYellow = (source: string): string | null => source.match(RED_OR_YELLOW)?.[0] ?? null

for (const [name, source] of surfaces) {
  runTest(`${name} uses the shared classes, no red or yellow utility colours`, () => {
    assert.ok(usesShared(source), 'ui-notice / ui-error')
    assert.equal(redOrYellow(source), null)
  })
}

runTest('sign-in errors and notices use the shared classes', () => {
  assert.equal((login.match(/\{error \? <div role="alert" className="ui-error">/g) ?? []).length, 6, 'every sign-in error line')
  assert.doesNotMatch(login, /rounded-xl bg-(?:red|amber|green)-50/)
  assert.doesNotMatch(login, /text-(?:red|rose)-\d/)
})

runTest('the toast colours are tones of the shared notice, not solid fills', () => {
  const tones = fn('app/appShellUtils.ts', 'getNotificationColor')
  assert.doesNotMatch(tones, /bg-/)
  for (const tone of ['is-ok', 'is-error', 'is-warn', 'is-info']) assert.ok(tones.includes(tone), tone)
})

runTest('an error is dark text on a pale highlight, and a warning is not a yellow slab', () => {
  const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const error = between(css, '.ui-error, .ui-error-field {', '}')
  assert.match(error, /color: #111827;/)
  assert.match(error, /border-left: 3px solid #dc2626;/)
  const notice = between(css, '  .ui-notice {', '}')
  assert.match(notice, /background: #ffffff;/)
  assert.doesNotMatch(between(css, '.ui-notice.is-warn {', '}'), /background/)
})

// One line: one text element, and nothing that starts a second line.
const secondLine = (source: string): string | null => {
  const texts = (source.match(/className="ui-notice-text/g) ?? []).length
  if (texts !== 1) return `${texts} text elements`
  return source.match(/<p[\s>]|<br\s*\/?>|<div className="[^"]*\bmt-/)?.[0] ?? null
}
const bars = new Set(['sync error bar', 'offline bar', 'update bar', 'daily limit bar', 'read budget bar', 'staff install bar'])

for (const [name, source] of surfaces) {
  if (!bars.has(name)) continue
  runTest(`${name} is one line`, () => assert.equal(secondLine(source), null))
}

runTest('mutant: red text or a yellow slab on a surface is caught', () => {
  assert.notEqual(redOrYellow('<div className="bg-yellow-600 ui-notice">'), null)
  assert.notEqual(redOrYellow('<p className="text-red-600">'), null)
})

runTest('mutant: a second line in a bar is caught', () => {
  const [, bar] = surfaces[4]
  assert.equal(secondLine(bar), null)
  assert.notEqual(secondLine(bar.replace('</span>', '</span><p>more</p>')), null)
  assert.notEqual(secondLine(bar.replace('</span>', '</span><span className="ui-notice-text">more</span>')), null)
})

runTest('a paused report reads as a warning, not an error', () => {
  for (const path of ['components/sales/Sales.tsx', 'components/returns/Returns.tsx', 'components/products/Products.tsx', 'components/inventory/Inventory.tsx', 'components/dashboard/Dashboard.tsx', 'components/inventory/InventoryChecksPage.tsx', 'components/sales/reports/ReportFrame.tsx']) {
    assert.match(read(path), /loadErrorClass\(/, path)
  }
  const shed = read('api/readBudgetShed.ts')
  assert.match(shed, /includes\(pause\.timeText\) \? 'ui-notice is-warn pr-3' : 'ui-error'/)
  assert.doesNotMatch(read('components/sales/reports/ReportFrame.tsx'), /ui-danger/)
})

runTest('the update bar is tinted and its Restart button is filled, so it is seen without looking for it', () => {
  const bar = whole('components/shared/AppUpdateBanner.tsx')
  assert.match(bar, /ui-notice is-update/)
  assert.match(bar, /btn-primary/)
  assert.match(read('styles/main.css'), /\.ui-notice\.is-update \{ background: #dbeafe;/)
})

const packEn = JSON.parse(read('lang/en.json')) as Record<string, string>
const packKm = JSON.parse(read('lang/km.json')) as Record<string, string>

runTest('a standing connection notice never claims a save was lost', () => {
  for (const key of ['offline_saving_blocked_title', 'server_reconnecting', 'pos_saving_needs_connection']) {
    assert.match(packEn[key], /Can't save/, key)
    assert.doesNotMatch(packEn[key], /Not saved/i, key)
    assert.ok(packKm[key].includes('អាចរក្សាទុក'), key)
    assert.ok(!packKm[key].includes('មិនបានរក្សាទុក'), key)
  }
})

runTest('a short notice keeps the fact the reader needs, and stays true', () => {
  const needed: Record<string, [RegExp, string]> = {
    read_budget_reserved_banner: [/Sales, payments, returns work/, 'ប្រគល់មកវិញ'],
    read_budget_shed_banner: [/stock check paused/, 'ពិនិត្យស្តុក'],
    delivery_contact_has_sales: [/can't delete\. If duplicate, merge/, 'លុបមិនបាន។ បើស្ទួន'],
    d1_daily_limit_banner: [/Nothing saves until 07:00/, 'រក្សាទុកមិនបាន'],
    contact_undo_phone_hidden: [/Nothing changed\. Edit it directly/, 'គ្មានអ្វីប្ដូរ'],
    cannot_manage_admin_account: [/^Can't change other admin accounts$/, 'មិនអាចកែ'],
    database_backend_misconfigured: [/Contact admin/, 'អ្នកគ្រប់គ្រង'],
    device_wait_stopped: [/Admin must approve/, 'អ្នកគ្រប់គ្រង'],
  }
  for (const [key, [english, khmer]] of Object.entries(needed)) {
    assert.match(packEn[key], english, key)
    assert.ok(packKm[key].includes(khmer), key)
  }
})

runTest('the bell shows the whole alert name, wrapped, never cut', () => {
  const bell = whole('components/shared/NotificationCenter.tsx')
  const label = bell.match(/<span className="([^"]*)">\{item\.displayLabel\}<\/span>/)?.[1]
  assert.ok(label, 'the bell row label')
  assert.match(label, /\bbreak-words\b/)
  assert.doesNotMatch(label, /\b(?:truncate|line-clamp-\d|whitespace-nowrap|overflow-hidden)\b/)
})

if (failed > 0) { console.error(`${failed} failed`); process.exit(1) }
console.log('noticeLooks: all passed')
