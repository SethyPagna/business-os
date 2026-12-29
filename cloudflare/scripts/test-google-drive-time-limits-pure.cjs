// Every call to Google has a time limit. A limit reached says so in plain
// words, saves nothing that did not happen, and a second try does not leave
// two copies of one backup.
//
// Google is pretended here: nothing is sent. The limits are recorded, then cut
// to a few milliseconds so a silent Google does not make the test wait.
//
// Run: node scripts/test-google-drive-time-limits-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function load(name, stubs = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', `${name}.ts`)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText
  const moduleObj = { exports: {} }
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    new Function('exports', 'require', 'module', output)(moduleObj.exports, require, moduleObj)
  } finally {
    Module._load = originalLoad
  }
  return moduleObj.exports
}

const limits = new WeakMap()
AbortSignal.timeout = (ms) => {
  const controller = new AbortController()
  limits.set(controller.signal, ms)
  setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), 20)
  return controller.signal
}

// ---- pretend Google ---------------------------------------------------------
let settings
let drive
let folders
let silent // the kind of call Google does not answer
let stalls // the kind of call whose answer begins and never ends
let calls

function reset() {
  settings = new Map([
    ['drive_sync_refresh_token', 'refresh'], ['drive_sync_access_token', 'access'],
    ['drive_sync_access_token_expires_at', new Date(Date.now() + 3600_000).toISOString()],
    ['drive_sync_folder_id', 'folder'],
  ])
  drive = []
  folders = 0
  silent = ''
  stalls = ''
  calls = []
}
const expireToken = () => settings.set('drive_sync_access_token_expires_at', '')

function kindOf(url, method) {
  if (url.hostname === 'oauth2.googleapis.com') return 'token'
  if (url.hostname === 'openidconnect.googleapis.com') return 'account'
  if (url.pathname === '/upload/drive/v3/files') return 'upload-start'
  if (url.pathname === '/upload/session') return 'upload'
  if (url.searchParams.get('alt') === 'media') return 'download'
  if (method === 'PATCH') return 'bin'
  if (method === 'POST') return 'folder-create'
  return url.searchParams.get('q').includes('mimeType =') ? 'folder-search' : 'list'
}

let pendingUpload = null
global.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const kind = kindOf(url, init.method || 'GET')
  const signal = init.signal
  assert.ok(signal && limits.has(signal), `no time limit on the ${kind} call`)
  calls.push({ kind, ms: limits.get(signal) })
  const never = () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  // Google can have the whole upload and the answer can still be lost.
  if (kind === 'upload') {
    drive.unshift({ id: `copy-${drive.length + 1}`, size: '8', mimeType: 'application/json', createdTime: new Date().toISOString(), appProperties: pendingUpload })
  }
  if (silent === kind) return never()
  if (stalls === kind) {
    return new Response(new ReadableStream({ start: (c) => signal.addEventListener('abort', () => c.error(signal.reason)) }), {
      headers: { 'content-type': 'application/json' },
    })
  }
  if (kind === 'token') return Response.json({ access_token: 'access', refresh_token: 'refresh-2', expires_in: 3600 })
  if (kind === 'account') return Response.json({ email: 'shop@example.com' })
  if (kind === 'folder-search') return Response.json({ files: [] })
  if (kind === 'folder-create') { folders += 1; return Response.json({ id: 'folder' }) }
  if (kind === 'list') return Response.json({ files: drive.filter((file) => !file.trashed) })
  if (kind === 'upload-start') {
    pendingUpload = JSON.parse(init.body).appProperties
    return new Response('', { headers: { location: 'https://www.googleapis.com/upload/session' } })
  }
  if (kind === 'upload') return Response.json({ id: drive[0].id, size: '8' })
  if (kind === 'bin') {
    Object.assign(drive.find((file) => url.pathname.endsWith(`/${file.id}`)), JSON.parse(init.body))
    return Response.json({})
  }
  throw new Error(`Unexpected ${kind}`)
}

const staged = new Map()
const env = {
  APP_ENCRYPTION_KEY: 'k', GOOGLE_DRIVE_CLIENT_ID: 'client', GOOGLE_DRIVE_CLIENT_SECRET: 'secret',
  BUSINESS_OS_ADMIN_URL: 'https://admin.shop-one.example',
  ASSETS: {
    async get() { return { body: new Blob([new Uint8Array(8)]).stream(), size: 8, customMetadata: {} } },
    async head() { return null },
    async put(key, body) { await new Response(body).arrayBuffer(); staged.set(key, {}); return { key, size: 8 } },
    async list() { return { objects: [], truncated: false } },
    async delete(key) { staged.delete(key) },
  },
}

const lib = load('googleDrive', {
  './fetchWithin': load('fetchWithin'),
  './db': {
    getDb: () => ({
      prepare: () => ({
        all: async (keys) => keys.filter((key) => settings.has(key)).map((key) => ({ key, value: settings.get(key) })),
        run: async ({ key, value }) => { settings.set(key, value); return { changes: 1 } },
      }),
    }),
  },
  './secretCrypto': {
    decryptSecret: async (value) => value, encryptSecret: async (value) => value, upgradeLegacySecret: async () => null,
  },
  './planTier': { getPlanLimits: () => ({ driveStaleMirrorHours: 24 }) },
  './backup': {
    DRIVE_STAGED_BACKUP_PREFIX: 'backups/cloudflare/drive-staged-',
    listCloudflareBackups: async () => [{ key: 'backups/cloudflare/today.json', name: 'today.json', finalized: true, size: 8 }],
    inspectCloudflareBackupStream: async (stream) => { await new Response(stream).arrayBuffer(); return {} },
    validateCloudflareBackup: async () => ({ restorable: true }),
  },
})

const tests = []
const check = (name, fn) => tests.push({ name, fn })
const made = (kind) => calls.filter((call) => call.kind === kind).length
const PLAIN = /^Google did not answer in time\. Try again\.$/
const copy = (id, key) => ({
  id, name: `${id}.json`, size: '8', mimeType: 'application/json', md5Checksum: 'a'.repeat(32), createdTime: '2026-01-01T00:00:00Z',
  appProperties: { businessOsBackup: 'true', status: 'finalized', backupKey: `backups/cloudflare/${key}.json`, shop: 'admin.shop-one.example' },
})

check('every call has a limit: short where a person waits, long for the copy itself', async () => {
  assert.deepEqual(await lib.completeDriveOauth(env, 'code', 'verifier', 1), { success: true })
  expireToken()
  settings.set('drive_sync_folder_id', '')
  for (let i = 0; i < 10; i += 1) drive.push(copy(`old-${i}`, `old-${i}`))
  const pushed = await lib.pushBackupToDrive(env)
  assert.equal(pushed.success, true, pushed.error)
  drive = [{ ...copy('today', 'today'), mimeType: 'application/json' }]
  silent = 'download'
  await assert.rejects(() => lib.stageLatestDriveBackupToR2(env))
  const seen = Object.fromEntries(calls.map((call) => [call.kind, call.ms]))
  assert.deepEqual(seen, {
    token: 15_000, account: 15_000, 'folder-search': 15_000, 'folder-create': 15_000,
    list: 30_000, 'upload-start': 30_000, bin: 30_000, upload: 600_000, download: 600_000,
  })
})

check('connecting: no answer is said plainly and nothing is saved', async () => {
  silent = 'token'
  settings.clear()
  const result = await lib.completeDriveOauth(env, 'code', 'verifier', 1)
  assert.equal(result.success, false)
  assert.match(result.error, PLAIN)
  assert.equal(settings.size, 0)
})

check('renewing the token: the connection is kept and the status says what happened', async () => {
  expireToken()
  silent = 'token'
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.success, false)
  assert.match(result.error, PLAIN)
  assert.match(settings.get('drive_sync_last_error'), PLAIN)
  assert.equal(settings.get('drive_sync_refresh_token'), 'refresh')
})

check('a half-received answer is not read as "no folder" or "no copies"', async () => {
  settings.set('drive_sync_folder_id', '')
  stalls = 'folder-search'
  assert.match((await lib.pushBackupToDrive(env)).error, PLAIN)
  assert.equal(folders, 0, 'a second folder was made')
  settings.set('drive_sync_folder_id', 'folder')
  stalls = 'list'
  assert.match((await lib.pushBackupToDrive(env)).error, PLAIN)
  assert.equal(made('upload-start'), 0, 'the backup was sent again')
})

check('an upload whose answer was lost is found again, not sent twice', async () => {
  silent = 'upload'
  const first = await lib.pushBackupToDrive(env)
  assert.equal(first.success, false)
  assert.match(first.error, PLAIN)
  assert.equal(settings.get('drive_sync_last_synced_at'), undefined)
  silent = ''
  const second = await lib.pushBackupToDrive(env)
  assert.equal(second.success, true, second.error)
  assert.equal(second.fileId, 'copy-1')
  assert.equal(made('upload'), 1)
  assert.equal(drive.length, 1)
})

check('a second copy of one backup goes to the bin and does not use one of the ten places', async () => {
  drive.push(copy('newest', 'today'), copy('twin', 'today'))
  for (let i = 0; i < 9; i += 1) drive.push(copy(`old-${i}`, `old-${i}`))
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.success, true, result.error)
  assert.deepEqual(drive.filter((file) => file.trashed).map((file) => file.id), ['twin'])
})

check('a download that stops leaves nothing prepared', async () => {
  drive.push(copy('today', 'today'))
  stalls = 'download'
  await assert.rejects(() => lib.stageLatestDriveBackupToR2(env), (error) => PLAIN.test(error.message))
  assert.equal(staged.size, 0)
})

async function main() {
  let failed = 0
  for (const { name, fn } of tests) {
    reset()
    staged.clear()
    try {
      await fn()
      console.log('PASS', name)
    } catch (error) {
      failed += 1
      console.error('FAIL', name, '\n  ', String(error.message).split('\n')[0])
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} checks passed`)
  if (failed) process.exitCode = 1
}

main()
