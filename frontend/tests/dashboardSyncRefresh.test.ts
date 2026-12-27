// The Dashboard reads its figures once for one burst of changes. It used to follow the last name in a list of changed areas: a sale (stock, then sales) made it read everything twice, and after a phone
// woke up it heard only the last of 22 names, which it does not listen for, so the figures stayed as they were before the phone slept.
//
// Run: node tests/dashboardSyncRefresh.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const target = new EventTarget()
const kept = new Map([['businessos_user', JSON.stringify({ id: 1, role: 'admin' })]])
const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, String(value)) }, removeItem: (key: string) => { kept.delete(key) } }
Object.assign(globalThis, { localStorage: storage, sessionStorage: storage })
Object.assign(globalThis, { window: Object.assign(target, { localStorage: storage, sessionStorage: storage, location: { origin: 'https://admin.fixture.test', hostname: 'admin.fixture.test' }, setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) }) })
const { FOREGROUND_RESUME_SYNC_UPDATE_CHANNELS } = await import('../src/api/syncRuntime.ts')
const { FOREGROUND_RESUME_GAP_REASON } = await import('../src/utils/permissionRefreshAccumulator.ts')
const { createDashboardSync } = await import('../src/components/dashboard/dashboardSync.ts')

const settle = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms))
const update = (channel: string, detail: Record<string, unknown> = {}) => target.dispatchEvent(new CustomEvent('sync:update', { detail: { channel, ...detail } }))
const calls = { refresh: 0, imports: 0 }
const page = createDashboardSync({ refresh: () => { calls.refresh += 1 }, reloadImports: () => { calls.imports += 1 } })
const expect = async (label: string, refresh: number, imports: number, wait?: number) => {
  await settle(wait)
  assert.deepEqual(calls, { refresh, imports }, label)
  Object.assign(calls, { refresh: 0, imports: 0 })
  console.log(`ok  ${label}`)
}

page.show(true)
await expect('opening the page is not a change', 0, 0)
update('inventory', { source: 'pos-checkout' }); update('sales', { source: 'pos-checkout' })
await expect('a sale: one refresh', 1, 0)
for (const channel of ['sales', 'inventory', 'products']) update(channel, { payload: { action: 'create' } })
await expect('a sale at another till: one refresh', 1, 0, 1900)
for (const channel of FOREGROUND_RESUME_SYNC_UPDATE_CHANNELS) update(channel, { reason: FOREGROUND_RESUME_GAP_REASON })
await expect('a phone wakes after a gap: one refresh, and the imports are read again', 1, 1)
for (const channel of FOREGROUND_RESUME_SYNC_UPDATE_CHANNELS) update(channel, { reason: 'foreground-resume' })
await expect('a phone wakes without a gap: one refresh', 1, 0)
const reconnected = () => target.dispatchEvent(new CustomEvent('sync:reconnected'))
const http = await import('../src/api/http.ts')
http.setSyncServerUrl('https://sync.example.test')
let reads = 0
const figure = () => http.route('dashboard:get:today', async () => { reads += 1; return { reads } })
assert.deepEqual([await figure(), await figure()], [{ reads: 1 }, { reads: 1 }], 'a figure read a moment ago is used again')
reconnected()
await expect('only the live connection dropped and came back: one refresh, and the imports', 1, 1, 1200)
assert.deepEqual(await figure(), { reads: 2 }, 'the refresh after a reconnect reads the figures again')
reconnected()
for (const channel of FOREGROUND_RESUME_SYNC_UPDATE_CHANNELS) update(channel, { reason: FOREGROUND_RESUME_GAP_REASON })
await expect('a phone wakes and reconnects: one refresh for both', 1, 1, 1200)
update('customers'); update('files'); update('sales', { reason: 'cache-refresh' })
await expect('areas the page does not show, and the echo of its own reading: nothing', 0, 0)
update('products:search')
await expect('part of an area counts as the area', 1, 0)

page.show(false)
update('sales'); await settle(300); update('returns'); reconnected()
await expect('hidden: nothing is read', 0, 0)
page.show(true); page.show(true)
await expect('shown again: one refresh for all it missed', 1, 0)
page.show(false); page.show(true)
await expect('shown again with nothing missed: nothing', 0, 0)
reconnected()
page.stop()
update('sales'); reconnected()
await expect('closed: nothing', 0, 0, 1200)

// The page switches it on while it is the page on screen, and off when it leaves.
const source = readFileSync(new URL('../src/components/dashboard/dashboardSync.ts', import.meta.url), 'utf8')
assert.match(source, /useEffect\(\(\) => \{ sync\.current\?\.show\(isActive\) \}, \[isActive\]\)/)
assert.match(readFileSync(new URL('../src/components/dashboard/Dashboard.tsx', import.meta.url), 'utf8'), /useDashboardSync\(isActive, /)
console.log('dashboardSyncRefresh.test.ts passed')
