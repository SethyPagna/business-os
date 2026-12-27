// The off-site copies in Google Drive: only this shop's copies are ever pruned,
// they go to Drive's bin and are never deleted outright, and a restore never
// takes a doubtful "latest" copy without a person choosing it.
//
// Drive is pretended here: nothing is sent to Google.
//
// Run: node scripts/test-google-drive-copy-safety-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function load(name, stubs) {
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

const MD5 = '0123456789abcdef0123456789abcdef'
const SHOP = 'admin.shop-one.example'
const OTHER_SHOP = 'admin.shop-two.example'

// ---- pretend shop -----------------------------------------------------------
let settings
let drive
let ownBackups
let deletedForGood
let clock
let uploadMetadata

function reset() {
  settings = new Map([
    ['drive_sync_refresh_token', 'refresh'], ['drive_sync_access_token', 'access'],
    ['drive_sync_access_token_expires_at', new Date(Date.now() + 3600_000).toISOString()],
    ['drive_sync_folder_id', 'folder'],
  ])
  drive = []
  ownBackups = []
  deletedForGood = []
  clock = Date.parse('2026-01-01T00:00:00Z')
  uploadMetadata = null
}

/** One copy in the Drive folder, newer than every copy added before it. */
function copy(id, { size = 100_000, shop, key = `backups/cloudflare/${id}.json`, mimeType = 'application/json' } = {}) {
  clock += 60_000
  drive.push({
    id, name: `${id}.json`, size: String(size), mimeType, md5Checksum: MD5, createdTime: new Date(clock).toISOString(), trashed: false,
    appProperties: { businessOsBackup: 'true', status: 'finalized', backupKey: key, ...(shop ? { shop } : {}) },
  })
  return drive[drive.length - 1]
}
const own = (name, size = 100_000) => ownBackups.push({ key: `backups/cloudflare/${name}.json`, name: `${name}.json`, finalized: true, size })
const kept = () => drive.filter((file) => !file.trashed).map((file) => file.id)
const binned = () => drive.filter((file) => file.trashed).map((file) => file.id)

global.fetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = init.method || 'GET'
  const id = url.pathname.startsWith('/drive/v3/files/') ? url.pathname.split('/').pop() : ''
  if (url.pathname === '/drive/v3/files' && method === 'GET') {
    assert.match(url.searchParams.get('q'), /trashed = false/)
    return Response.json({ files: drive.filter((file) => !file.trashed).sort((a, b) => b.createdTime.localeCompare(a.createdTime)) })
  }
  if (id && method === 'PATCH') {
    Object.assign(drive.find((file) => file.id === id), JSON.parse(init.body))
    return Response.json({ id })
  }
  if (id && method === 'DELETE') {
    deletedForGood.push(id)
    drive = drive.filter((file) => file.id !== id)
    return new Response(null, { status: 204 })
  }
  if (id && url.searchParams.get('alt') === 'media') {
    const file = drive.find((candidate) => candidate.id === id)
    return new Response(new Uint8Array(Number(file.size)), { headers: { 'content-type': file.mimeType, 'content-length': file.size } })
  }
  if (url.pathname === '/upload/drive/v3/files') {
    uploadMetadata = JSON.parse(init.body)
    return new Response('', { headers: { location: 'https://www.googleapis.com/upload/session' } })
  }
  if (url.pathname === '/upload/session') return Response.json({ id: 'uploaded', size: '8' })
  throw new Error(`Unexpected fetch: ${method} ${url}`)
}

const staged = new Map()
const env = {
  APP_ENCRYPTION_KEY: 'k', GOOGLE_DRIVE_CLIENT_ID: 'client', GOOGLE_DRIVE_CLIENT_SECRET: 'secret',
  BUSINESS_OS_ADMIN_URL: `https://${SHOP}`,
  ASSETS: {
    async get() { return { body: new Blob([new Uint8Array(8)]).stream(), size: 8, customMetadata: {} } },
    async head() { return null },
    async put(key, body) {
      const item = { key, size: (await new Response(body).arrayBuffer()).byteLength, uploaded: new Date() }
      staged.set(key, item)
      return item
    },
    async list() { return { objects: [...staged.values()], truncated: false } },
    async delete() {},
  },
}

const lib = load('googleDrive', {
  './fetchWithin': { fetchWithin: (_ms, url, init) => fetch(url, init), isTimeLimitError: () => false },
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
    listCloudflareBackups: async () => [...ownBackups].reverse(),
    inspectCloudflareBackupStream: async (stream) => { await new Response(stream).arrayBuffer(); return {} },
    validateCloudflareBackup: async (_env, key) => ({ key, restorable: true }),
  },
})

const tests = []
const check = (name, fn) => tests.push({ name, fn })

async function refusal(options) {
  try {
    const result = await lib.stageLatestDriveBackupToR2(env, options)
    assert.fail(`staged ${result.driveFileId} without asking`)
  } catch (error) {
    assert.equal(error.code, 'drive_copy_choice_needed', String(error))
    return error
  }
}

// ---- pruning and marking ----------------------------------------------------
check('a new copy carries this shop\'s mark, which is the staff address', async () => {
  own('today')
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.success, true, result.error)
  assert.equal(uploadMetadata.appProperties.shop, SHOP)
})

check('only this shop\'s oldest copies leave, and only to the bin', async () => {
  for (let i = 0; i < 3; i += 1) copy(`before-marks-${i}`)
  for (let i = 0; i < 12; i += 1) copy(`theirs-${i}`, { shop: OTHER_SHOP })
  for (let i = 0; i < 10; i += 1) copy(`ours-${i}`, { shop: SHOP })
  own('today')
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.success, true, result.error)
  assert.deepEqual(deletedForGood, [], 'a copy was deleted outright')
  assert.deepEqual(binned(), ['ours-0'], 'the new upload and nine older ones are the ten kept')
})

check('a copy from before the marks is ours only while our storage still lists it', async () => {
  copy('old-listed')
  copy('old-unlisted')
  for (let i = 0; i < 9; i += 1) copy(`ours-${i}`, { shop: SHOP })
  own('old-listed')
  own('today')
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.success, true, result.error)
  assert.deepEqual(deletedForGood, [])
  assert.deepEqual(binned(), ['old-listed'])
  assert.ok(kept().includes('old-unlisted'))
})

// ---- choosing a copy to restore ---------------------------------------------
check('this shop\'s newest copy is staged without a question', async () => {
  copy('yesterday', { shop: SHOP })
  copy('today', { shop: SHOP, size: 90_000 })
  assert.equal((await lib.stageLatestDriveBackupToR2(env)).driveFileId, 'today')
})

check('a newest copy from before the marks is staged while our storage lists it', async () => {
  copy('today')
  own('today')
  assert.equal((await lib.stageLatestDriveBackupToR2(env)).driveFileId, 'today')
})

check('a new empty shop\'s copy on top of the real ones is not taken by itself', async () => {
  copy('real', { size: 500_000 })
  copy('empty', { shop: SHOP, size: 900 })
  own('empty', 900)
  const error = await refusal()
  assert.match(error.message, /much smaller/)
  assert.deepEqual(error.files.map((file) => [file.id, file.shop, file.size]), [['empty', 'this', 900], ['real', 'unknown', 500_000]])
  assert.ok(error.files.every((file) => file.name && file.createdTime))
  assert.equal(staged.size, 0)
  assert.equal((await lib.stageLatestDriveBackupToR2(env, { fileId: 'real' })).driveFileId, 'real')
})

check('a newer copy of another shop, or of nobody we know, is not taken by itself', async () => {
  copy('ours', { shop: SHOP })
  copy('theirs', { shop: OTHER_SHOP })
  assert.deepEqual((await refusal()).files.map((file) => file.shop), ['other', 'this'])
  reset()
  copy('unknown')
  assert.deepEqual((await refusal()).files.map((file) => file.shop), ['unknown'])
  await assert.rejects(() => lib.stageLatestDriveBackupToR2(env, { fileId: 'gone' }), /no longer in the Google Drive folder/)
})

check('a smaller compressed copy is not measured against an older plain one', async () => {
  copy('plain', { shop: SHOP, size: 500_000 })
  copy('packed', { shop: SHOP, size: 40_000, mimeType: 'application/gzip' })
  drive[1].name = 'packed.json.gz'
  assert.equal((await lib.stageLatestDriveBackupToR2(env)).driveFileId, 'packed')
})

check('a tiny plain copy on top of packed ones is doubtful, and so is a packed one no packing explains', async () => {
  copy('packed', { shop: SHOP, size: 8_000_000, mimeType: 'application/gzip' }).name = 'packed.json.gz'
  copy('tiny', { shop: SHOP, size: 900 })
  await assert.rejects(lib.stageLatestDriveBackupToR2(env), { code: 'drive_copy_choice_needed' })
  drive = []
  copy('plain', { shop: SHOP, size: 90_000_000 })
  copy('tiny-packed', { shop: SHOP, size: 900, mimeType: 'application/gzip' }).name = 'tiny.json.gz'
  await assert.rejects(lib.stageLatestDriveBackupToR2(env), { code: 'drive_copy_choice_needed' })
})

check('a small shop is not measured against the big shop that shares the folder', async () => {
  copy('big-other', { shop: OTHER_SHOP, size: 9_000_000 })
  copy('mine', { shop: SHOP, size: 50_000 })
  const result = await lib.stageLatestDriveBackupToR2(env)
  assert.deepEqual([result.driveFileId, result.shop], ['mine', 'this'])
})

check('an emptied shop does not push its last three big copies into the bin', async () => {
  for (let day = 1; day <= 10; day += 1) copy(`full-${day}`, { shop: SHOP, size: 5_000_000 })
  for (let night = 1; night <= 20; night += 1) {
    ownBackups = []
    own(`empty-${night}`, 8)
    assert.equal((await lib.pushBackupToDrive(env)).success, true)
    copy(`empty-${night}`, { shop: SHOP, size: 8 })
  }
  assert.deepEqual(kept().filter((id) => id.startsWith('full-')), ['full-8', 'full-9', 'full-10'])
})

check('once the shop is as large again, the older ones go as before', async () => {
  for (let day = 1; day <= 3; day += 1) copy(`old-${day}`, { shop: SHOP, size: 5_000_000 })
  for (let day = 1; day <= 10; day += 1) copy(`new-${day}`, { shop: SHOP, size: 4_000_000 })
  own('today', 8)
  assert.equal((await lib.pushBackupToDrive(env)).success, true)
  assert.deepEqual(binned(), ['old-1', 'old-2', 'old-3', 'new-1'])
})

check('a copy of the same name and another size is not tonight\'s backup, and an unmarked one is left alone', async () => {
  own('tonight', 8)
  copy('cut-short', { shop: SHOP, key: 'backups/cloudflare/tonight.json', size: 3 })
  copy('unmarked', { key: 'backups/cloudflare/tonight.json', size: 700 })
  const result = await lib.pushBackupToDrive(env)
  assert.equal(result.fileId, 'uploaded', 'uploaded again')
  assert.deepEqual(binned(), ['cut-short'])
})

// ---- the job the page watches -----------------------------------------------
function queueWorld(stage) {
  const jobs = new Map()
  const cache = new Map()
  const queue = load('driveSyncQueue', {
    './backup': {
      getSystemJob: async (_env, id) => jobs.get(id) || null,
      storeSystemJob: async (_env, job) => { jobs.set(job.id, { ...job }); return jobs.get(job.id) },
    },
    './googleDrive': { stageLatestDriveBackupToR2: stage },
    './driveSyncAuthority': {},
  })
  const jobEnv = {
    BACKUP_QUEUE: { send: async () => {} },
    CACHE: { get: async (k) => cache.get(k) || null, put: async (k, v) => cache.set(k, v), delete: async (k) => cache.delete(k) },
  }
  return { queue, jobs, jobEnv }
}

check('a refusal ends the job with the list and is not tried again', async () => {
  const files = [{ id: 'a', name: 'a.json', createdTime: 'x', size: 1, shop: 'other' }]
  const { queue, jobs, jobEnv } = queueWorld(async () => {
    throw Object.assign(new Error('Choose which copy to prepare.'), { code: 'drive_copy_choice_needed', files })
  })
  const job = await queue.enqueueDriveRestoreStageJob(jobEnv)
  await queue.runQueuedDriveRestoreStage(jobEnv, job.id)
  const ended = jobs.get(job.id)
  assert.equal(ended.status, 'failed')
  assert.equal(ended.code, 'drive_copy_choice_needed')
  assert.deepEqual(ended.files, files)
  assert.equal(ended.error, 'Choose which copy to prepare.')
})

check('the chosen copy travels with the job', async () => {
  const asked = []
  const { queue, jobEnv } = queueWorld(async (_env, options) => { asked.push(options); return { backupKey: 'k' } })
  const job = await queue.enqueueDriveRestoreStageJob(jobEnv, 'chosen-id')
  await queue.runQueuedDriveRestoreStage(jobEnv, job.id)
  assert.deepEqual(asked, [{ fileId: 'chosen-id' }])
})

check('a chosen copy is never swapped for the one that is being prepared', async () => {
  const { queue, jobs, jobEnv } = queueWorld(async (_env, options) => ({ backupKey: options.fileId || 'newest' }))
  const first = await queue.enqueueDriveRestoreStageJob(jobEnv)
  await assert.rejects(queue.enqueueDriveRestoreStageJob(jobEnv, 'chosen-id'), { code: 'drive_copy_busy' })
  assert.equal((await queue.enqueueDriveRestoreStageJob(jobEnv)).id, first.id, 'the same wish joins the running job')
  assert.equal(jobs.size, 1)
  await queue.runQueuedDriveRestoreStage(jobEnv, first.id)
  const chosen = await queue.enqueueDriveRestoreStageJob(jobEnv, 'chosen-id')
  await assert.rejects(queue.enqueueDriveRestoreStageJob(jobEnv), { code: 'drive_copy_busy' })
  await queue.runQueuedDriveRestoreStage(jobEnv, chosen.id)
  assert.equal(jobs.get(chosen.id).result.backupKey, 'chosen-id')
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
