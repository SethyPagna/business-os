'use strict'
// The Worker's own list of addresses. A Worker may load a file of addresses with the first request for it (`late` in src/index.ts), so each of those files is loaded here,
// and what the source registers is held against the list: a file that is never loaded would otherwise never be asked, and no test would say so.
const fs = require('node:fs')
const path = require('node:path')

/** The edit of the bundle that lets a test read the list. */
const LIST = [/(app\d*)\.route\("\/api\/sync", createSyncRoute\(\)\);|late\d*\("\/api\/sync", .*\);/, (whole, app, _place, text) => (app ? `${whole} globalThis.__exactRoutes = { app: ${app} };`
  : `${whole} globalThis.__exactRoutes = { files: ${/(files\d*)\.push\(\{ at,/.exec(text)[1]}, app: ${/(app\d*)\.use\("\/api\/portal\/telegram\/webhook"/.exec(text)[1]} };`)]

/** Every entry, middleware included: { app: those on the app itself, files: [{ at, routes }] }. */
async function routesOf(world) {
  await world.send('GET', '/api/no-such-address', undefined, { as: null }) // the app itself may also be loaded with the first request
  const { app, files = [] } = globalThis.__exactRoutes
  return { app: app.routes, files: await Promise.all(files.map(async (file) => ({ at: file.at, routes: (await file.load()).routes }))) }
}
const allRoutes = ({ app, files }) => [...app, ...files.flatMap(({ at, routes }) => routes.map((r) => ({ method: r.method, path: `${at}${r.path === '/' ? '' : r.path}` })))]

const REGISTERED = /^\s*(?:app|route|router|frontDoor)\.(get|post|put|patch|delete)\(\s*(?:(['"`])(\/[^'"`$]*)\2)?/gm
/** What the source of `checkout` (its cloudflare folder) registers and the list does not hold, file by file. */
function missingRoutes(checkout, { app, files }) {
  const src = path.join(checkout, 'src'), missing = [], left = [...files]
  const late = new Map([...fs.readFileSync(path.join(src, 'index.ts'), 'utf8').matchAll(/^late\('([^']*)', .*?import\('\.\/([^']+)'\)/gm)].map(([, at, name]) => {
    const place = left.findIndex((file) => file.at === at)
    return [`${name}.ts`, place < 0 ? [] : left.splice(place, 1)[0].routes]
  }))
  let registered = 0
  for (const entry of fs.readdirSync(src, { recursive: true })) {
    const name = entry.replace(/\\/g, '/')
    if (!name.endsWith('.ts')) continue
    const found = [...fs.readFileSync(path.join(src, name), 'utf8').matchAll(REGISTERED)], own = late.get(name), held = own ?? app
    registered += found.length
    for (const [, verb, , address] of found) if (address && !held.some((r) => r.method === verb.toUpperCase() && (own ? r.path === address : r.path.endsWith(address)))) missing.push(`${name}: ${verb.toUpperCase()} ${address}`)
    const handlers = own?.filter((r) => r.method !== 'ALL').length // an address with a variable in it is only counted; one may be registered twice, the right first and then the action
    if (own && handlers < found.length) missing.push(`${name}: registers ${found.length} handlers, the list holds ${handlers} of them`)
  }
  return { missing, registered, late: late.size }
}

module.exports = { LIST, routesOf, allRoutes, missingRoutes }
