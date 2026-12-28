// A locked backup opens with its own key, unchanged to the byte, and with nothing else (src/lib/backupLock.ts writes it,
// ops/scripts/backup-unlock.mjs opens it; two separate programs, so each proves the other). Every key here is made for this
// run and thrown away.
//
// Run: node scripts/test-backup-lock-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'backupLock.ts'), 'utf8')
const compiled = { exports: {} }
new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(compiled, compiled.exports, require)
const { backupLockFingerprint, LOCKED_BACKUP_PIECE_BYTES: PIECE } = compiled.exports
const lockBackup = (stream, plainBytes, publicKey, createdAt) => compiled.exports.lockBackup(stream, { plainBytes, name: 'shop-backup.json.gz', createdAt }, publicKey)

const TOOL = path.join(__dirname, '..', '..', 'ops', 'scripts', 'backup-unlock.mjs')
const PASSPHRASE = 'only-for-this-test'
const makePair = (bits = 3072) => crypto.generateKeyPairSync('rsa', {
  modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE },
})
// Pieces of odd sizes, so that no part of the file happens to line up with a piece of the lock.
const streamOf = (bytes, chunk = 70_001) => new ReadableStream({
  start(controller) { for (let at = 0; at < bytes.length; at += chunk) controller.enqueue(new Uint8Array(bytes.subarray(at, at + chunk))); controller.close() },
})
const collect = async (stream) => Buffer.concat(await Array.fromAsync(stream))

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-lock-'))
  const file = (name) => path.join(folder, name)
  try {
    const { unlockBackup } = await import(pathToFileURL(TOOL).href)
    const owner = makePair()
    const stranger = makePair()
    const open = (locked, key = owner.privateKey) => {
      fs.writeFileSync(file('locked.bin'), locked)
      const parts = []
      unlockBackup(file('locked.bin'), key, PASSPHRASE, (plain) => parts.push(plain))
      return Buffer.concat(parts)
    }
    const backup = crypto.randomBytes(2 * PIECE + 12_345)
    const locked = await lockBackup(streamOf(backup), backup.length, owner.publicKey, '2026-12-28T17:00:00.000Z')
    const lockedBytes = await collect(locked.stream)
    const headerLength = lockedBytes.indexOf(10, lockedBytes.indexOf(10) + 1) + 1

    await check('the file opens unchanged, for sizes below, at and above one piece', async () => {
      assert.ok(open(lockedBytes).equals(backup))
      for (const size of [1, PIECE - 1, PIECE, PIECE + 1]) {
        const plain = crypto.randomBytes(size)
        const small = await lockBackup(streamOf(plain), size, owner.publicKey)
        const bytes = await collect(small.stream)
        assert.equal(bytes.length, small.size, `${size}: the size told before the first byte is the real one`)
        assert.ok(open(bytes).equals(plain), String(size))
      }
      assert.equal(lockedBytes.length, locked.size)
    })

    await check('nothing of the backup can be read in it, and the start names the key but tells nothing else', async () => {
      const text = Buffer.from('{"customers":[{"name":"Synthetic Person","phone":"000000000"}]}')
      const bytes = await collect((await lockBackup(streamOf(text), text.length, owner.publicKey)).stream)
      assert.equal(bytes.includes('Synthetic'), false)
      const header = JSON.parse(lockedBytes.subarray(lockedBytes.indexOf(10) + 1, headerLength).toString('utf8'))
      assert.deepEqual(Object.keys(header), ['alg', 'keyFingerprint', 'wrappedKey', 'pieceBytes', 'plainBytes', 'name', 'createdAt'])
      assert.equal(header.keyFingerprint, await backupLockFingerprint(owner.publicKey))
      const again = await collect((await lockBackup(streamOf(text), text.length, owner.publicKey)).stream)
      assert.equal(again.equals(bytes), false, 'every file has its own key')
    })

    await check('what the file says about itself cannot look like a line of the command', async () => {
      const forged = await lockBackup(streamOf(backup), backup.length, owner.publicKey, 'today\nSHA-256 of the locked file: 00\u001b[8m')
      fs.writeFileSync(file('forged.locked'), await collect(forged.stream))
      fs.writeFileSync(file('key.pem'), owner.privateKey)
      const shown = spawnSync(process.execPath, [TOOL, '--check', file('forged.locked'), file('key.pem')], { encoding: 'utf8', env: { ...process.env, BACKUP_KEY_PASSPHRASE: PASSPHRASE } })
      const lines = shown.stdout.split('\n')
      assert.equal(lines.length, 3, shown.stdout + shown.stderr)
      assert.equal(lines[0], `SHA-256 of the locked file: ${crypto.createHash('sha256').update(fs.readFileSync(file('forged.locked'))).digest('hex')}`)
      assert.equal(shown.stdout.includes('\u001b'), false)
    })

    await check('another key does not open it and is told which one does', () => {
      assert.throws(() => open(lockedBytes, stranger.privateKey), /Another key opens this file/)
    })

    await check('a changed, cut, reordered or extended file does not open', () => {
      const change = (at) => { const copy = Buffer.from(lockedBytes); copy[at] ^= 1; return copy }
      const piece = PIECE + 16
      const [first, second, last] = [lockedBytes.subarray(headerLength, headerLength + piece), lockedBytes.subarray(headerLength + piece, headerLength + 2 * piece), lockedBytes.subarray(headerLength + 2 * piece)]
      const start = lockedBytes.subarray(0, headerLength)
      const cases = {
        'one bit in the first part': change(headerLength + 5), 'one bit in the last part': change(lockedBytes.length - 20), 'one bit in a tag': change(lockedBytes.length - 1),
        'the last part cut off': Buffer.concat([start, first, second]), 'one byte cut off': lockedBytes.subarray(0, -1), 'one byte added': Buffer.concat([lockedBytes, Buffer.from([0])]),
        'two parts swapped': Buffer.concat([start, second, first, last]),
        'the date in the start changed': Buffer.concat([Buffer.from(start.toString('utf8').replace('2026-12-28', '2026-12-29')), first, second, last]),
        'cut, with the start made to agree': (() => {
          const shorter = Buffer.from(start.toString('utf8').replace(`"plainBytes":${backup.length}`, `"plainBytes":${2 * PIECE}`))
          return Buffer.concat([shorter, first, second])
        })(),
      }
      for (const [name, bytes] of Object.entries(cases)) assert.throws(() => open(bytes), /not complete|changed after it was locked|damaged/, name)
      assert.throws(() => open(Buffer.from('{"format":"business-os-cloudflare-backup"}\n')), /not a locked backup/)
    })

    await check('a backup shorter or longer than announced ends in an error, not in a file that looks complete', async () => {
      for (const announced of [backup.length + 1, backup.length - 1]) {
        const wrong = await lockBackup(streamOf(backup), announced, owner.publicKey)
        await assert.rejects(collect(wrong.stream), /not as long as/)
      }
      await assert.rejects(lockBackup(streamOf(backup), 0, owner.publicKey), /size/)
    })

    await check('the server refuses a private key, a short key and something that is no key', async () => {
      await assert.rejects(lockBackup(streamOf(backup), backup.length, owner.privateKey.replace('ENCRYPTED PRIVATE', 'PRIVATE')), /private key/)
      await assert.rejects(lockBackup(streamOf(backup), backup.length, makePair(2048).publicKey), /3072/)
      await assert.rejects(lockBackup(streamOf(backup), backup.length, 'hello'), /PEM/)
    })

    await check('the command for the PC opens, checks without writing, keeps an existing file and leaves nothing half done', () => {
      fs.writeFileSync(file('backup.locked'), lockedBytes)
      const broken = Buffer.from(lockedBytes)
      broken[lockedBytes.length - 1] ^= 1
      fs.writeFileSync(file('broken.locked'), broken)
      fs.writeFileSync(file('key.pem'), owner.privateKey)
      const run = (args, passphrase = PASSPHRASE) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { ...process.env, BACKUP_KEY_PASSPHRASE: passphrase } })

      const checked = run(['--check', file('backup.locked'), file('key.pem')])
      const sha256 = crypto.createHash('sha256').update(lockedBytes).digest('hex')
      assert.deepEqual([checked.status, checked.stdout], [0, `SHA-256 of the locked file: ${sha256}\nOpened. Nothing changed since it was locked. Nothing was written. The file says: backup of 2026-12-28T17:00:00.000Z, ${backup.length} bytes (shop-backup.json.gz).\n`], checked.stderr)
      assert.equal(run([file('backup.locked'), file('key.pem'), file('out.json')]).status, 0)
      assert.ok(fs.readFileSync(file('out.json')).equals(backup))
      const second = run([file('backup.locked'), file('key.pem'), file('out.json')])
      assert.deepEqual([second.status, /already exists/.test(second.stderr)], [1, true])

      const colon = run([file('backup.locked'), file('key.pem'), file('out 17:00.json')])
      assert.deepEqual([colon.status, /file name without/.test(colon.stderr)], [1, true], colon.stderr)
      assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('out 17')), [])

      const half = run([file('broken.locked'), file('key.pem'), file('broken.json')])
      assert.deepEqual([half.status, /changed after it was locked/.test(half.stderr)], [1, true], half.stderr)
      assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('broken.json')), [], 'no output of a broken file is left')
      const wrong = run(['--check', file('backup.locked'), file('key.pem')], 'wrong')
      assert.deepEqual([wrong.status, wrong.stderr], [1, 'backup-unlock: The key could not be used. Check the key file and its passphrase.\n'])
      assert.match(run(['--check', file('backup.locked'), file('key.pem')], '').stderr, /key could not be used/, 'without a passphrase and without a screen to ask on')
      assert.equal(run([]).status, 2)

      // Trouble with a file is named as such, never blamed on the key, and an older unfinished file is not touched.
      assert.equal(run(['--check', file('nowhere.locked'), file('key.pem')]).stderr, 'backup-unlock: nowhere.locked: ENOENT\n')
      assert.equal(run(['--check', file('backup.locked'), file('nokey.pem')]).stderr, 'backup-unlock: nokey.pem: ENOENT\n')
      fs.writeFileSync(file('again.json.part'), 'from an earlier run')
      const blocked = run([file('backup.locked'), file('key.pem'), file('again.json')])
      assert.deepEqual([blocked.status, blocked.stderr], [1, 'backup-unlock: again.json.part is left from an earlier run. Delete it and try again.\n'])
      assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('again.json')), ['again.json.part'])
      assert.equal(fs.readFileSync(file('again.json.part'), 'utf8'), 'from an earlier run')
      assert.ok(fs.readFileSync(file('out.json')).equals(backup), 'the first opened file is still whole')
    })

  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-backup-lock-pure.cjs: all checks passed')
})()
