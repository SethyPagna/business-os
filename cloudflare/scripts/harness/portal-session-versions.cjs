'use strict'
// The customer's session code in two versions, each in a small real app: `before` is lib/portalSession.ts of release 45, kept beside
// this file as it was, `now` is the one in src. Both take the database of the request, so they can share one.
const path = require('node:path')

const root = path.join(__dirname, '..', '..')
const FILES = { before: path.join(__dirname, 'portal-session-before.ts.txt'), now: path.join(root, 'src', 'lib', 'portalSession.ts') }

async function sessionApp(version) {
  const chosen = { name: 'version', setup(build) {
    build.onResolve({ filter: /portalSession$/ }, () => ({ path: FILES[version], namespace: 'version' }))
    build.onLoad({ filter: /.*/, namespace: 'version' }, (args) => ({ contents: require('node:fs').readFileSync(args.path, 'utf8'), loader: 'ts', resolveDir: path.join(root, 'src', 'lib') }))
  } }
  const out = await require('esbuild').build({
    stdin: { resolveDir: root, loader: 'ts', contents: `
      import { Hono } from 'hono'
      import { createPortalSession, getPortalAccountState, revokePortalSession } from './src/lib/portalSession'
      export const signIn = createPortalSession
      export const app = new Hono()
      app.get('/', async (c) => c.json(await getPortalAccountState(c)))
      app.post('/sign-out', async (c) => { await revokePortalSession(c); return c.json({ ok: true }) })` },
    bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], external: ['node:*'], logLevel: 'error', plugins: [chosen],
  })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', out.outputFiles[0].text)(mod.exports, require, mod)

  const request = async (DB, token, path_, method) => {
    const waits = []
    const answer = await mod.exports.app.request(path_, { method, headers: { cookie: `bos_portal=${token}` } }, { DB }, { waitUntil: (p) => waits.push(p), passThroughOnException() {} })
    const body = await answer.json()
    await Promise.all(waits)
    return { body, cookie: answer.headers.get('set-cookie') }
  }
  return {
    signIn: (DB, accountId) => mod.exports.signIn({ DB }, accountId),
    ask: (DB, token) => request(DB, token, '/', 'GET'),
    signOut: (DB, token) => request(DB, token, '/sign-out', 'POST'),
  }
}

module.exports = { sessionApp }
