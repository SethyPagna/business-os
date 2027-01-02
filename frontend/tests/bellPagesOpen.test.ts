import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { getHubDestinations, resolveHubSection } from '../src/components/shared/hubNavigation.ts'

// A press whose page the app does not know does nothing: every page and section sent by the Worker or named in a button must exist.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const worker = read('../../cloudflare/src/routes/notifications.ts')
const table = read('../src/AppContext.tsx').match(/const PAGE_PERMISSIONS[^{]*\{([\s\S]*?)\n\}/)![1]
const pages = [...table.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1])
const sent = [...worker.matchAll(/pageId: '([^']+)'/g)].map((m) => m[1])
assert.ok(sent.length > 10)
assert.deepEqual([...new Set(sent.filter((id) => !pages.includes(id)))], [])
const src = new URL('../src/', import.meta.url)
const pressed = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file))
  .flatMap((file) => [...readFileSync(new URL(file.replace(/\\/g, '/'), src), 'utf8').matchAll(/navigateTo\('([^']+)'/g)].map((m) => m[1]))
assert.deepEqual([...new Set(pressed.filter((id) => !pages.includes(id)))], [])

const anchors = [...worker.matchAll(/anchor: '(hub:[^']+)'/g)].map((m) => m[1])
const admin = { getPermissionTier: () => 'full', hasPermission: () => true, can: () => true }
for (const [anchor, page, section] of [['hub:settings:users:devices', 'settings', 'users'], ['hub:settings:backup', 'settings', 'backup'], ['hub:promotions:loyalty', 'promotions', 'loyalty']]) {
  assert.ok(anchors.includes(anchor), `the Worker sends ${anchor}`)
  const allowed = getHubDestinations(page, admin).map((row) => row.id)
  assert.equal(resolveHubSection(page, '/', `#${anchor}`, allowed, allowed[0]), section)
}
assert.match(read('../src/components/users/Users.tsx'), /\['#devices', '#hub:settings:users:devices'\]\.includes\(window\.location\.hash\)\) setTab\('devices'\)/)
console.log('PASS bellPagesOpen')
