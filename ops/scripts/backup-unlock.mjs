#!/usr/bin/env node
// Opens a locked backup (cloudflare/src/lib/backupLock.ts writes them) on the
// owner's own computer. The private key never enters this repository and is
// never sent anywhere.
//
//   node ops/scripts/backup-unlock.mjs <locked-file> <private-key.pem> <out-file>
//   node ops/scripts/backup-unlock.mjs --check <locked-file> <private-key.pem>
//
// --check opens the whole file, writes nothing and prints one line: the
// regular proof that the key still opens the newest copy.
// The key's passphrase is asked for and not shown (or taken from the variable
// BACKUP_KEY_PASSPHRASE). An existing output file is never replaced, and a
// file that turns out to be cut or changed leaves no output file behind.
//
// It proves that nothing changed since the file was locked, not who locked it:
// compare the printed SHA-256 with the one the shop's server wrote down.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { loadPrivateKey, publicKeyFingerprint } from './ops-crypto.mjs'

const MAGIC = 'BOSLOCK1'
const ALGORITHM = 'RSA-OAEP-SHA256+AES-256-GCM'
const TAG_BYTES = 16
const MAX_HEADER_BYTES = 16 * 1024
const MAX_PIECE_BYTES = 64 * 1024 * 1024

export class UnlockError extends Error {}

function readHeader(fd) {
  const start = Buffer.alloc(MAX_HEADER_BYTES)
  const length = fs.readSync(fd, start, 0, MAX_HEADER_BYTES, 0)
  const text = start.subarray(0, length)
  const firstEnd = text.indexOf(10)
  if (firstEnd < 0 || text.subarray(0, firstEnd).toString('latin1') !== MAGIC) throw new UnlockError('This is not a locked backup.')
  const secondEnd = text.indexOf(10, firstEnd + 1)
  let header = null
  if (secondEnd > 0) { try { header = JSON.parse(text.subarray(firstEnd + 1, secondEnd).toString('utf8')) } catch { header = null } }
  if (!header || header.alg !== ALGORITHM || !Number.isSafeInteger(header.plainBytes) || header.plainBytes <= 0
    || !Number.isSafeInteger(header.pieceBytes) || header.pieceBytes <= 0 || header.pieceBytes > MAX_PIECE_BYTES || typeof header.wrappedKey !== 'string') {
    throw new UnlockError('The start of this file is damaged, or it was made by a newer version.')
  }
  return { header, bytes: text.subarray(0, secondEnd + 1) }
}

/** Opens `lockedPath` piece by piece and hands every opened piece to `write`. Throws UnlockError on any change to the file. */
export function unlockBackup(lockedPath, privateKeyPem, passphrase, write) {
  const fd = fs.openSync(lockedPath, 'r')
  try {
    const { header, bytes } = readHeader(fd)
    let privateKey
    try {
      privateKey = loadPrivateKey(privateKeyPem, passphrase)
    } catch {
      // A wrong passphrase and a broken key file both end here; the words of the crypto library may quote neither.
      throw new UnlockError('The key could not be used. Check the key file and its passphrase.')
    }
    const fingerprint = publicKeyFingerprint(privateKey)
    if (fingerprint !== header.keyFingerprint) throw new UnlockError(`Another key opens this file. The file needs ${header.keyFingerprint}; this key is ${fingerprint}.`)
    let fileKey
    try {
      fileKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(header.wrappedKey, 'base64'))
    } catch {
      throw new UnlockError('The start of this file is damaged.')
    }
    const headerDigest = crypto.createHash('sha256').update(bytes).digest()
    const whole = crypto.createHash('sha256').update(bytes)
    const pieces = Math.ceil(header.plainBytes / header.pieceBytes)
    const expected = bytes.length + header.plainBytes + pieces * TAG_BYTES
    if (fs.fstatSync(fd).size !== expected) throw new UnlockError('This file is not complete.')
    let position = bytes.length
    for (let index = 0; index < pieces; index += 1) {
      const last = index === pieces - 1
      const plainLength = last ? header.plainBytes - index * header.pieceBytes : header.pieceBytes
      const piece = Buffer.alloc(plainLength + TAG_BYTES)
      if (fs.readSync(fd, piece, 0, piece.length, position) !== piece.length) throw new UnlockError('This file is not complete.')
      position += piece.length
      whole.update(piece)
      const nonce = Buffer.alloc(12)
      nonce.writeBigUInt64BE(BigInt(index), 4)
      const opener = crypto.createDecipheriv('aes-256-gcm', fileKey, nonce)
      opener.setAAD(Buffer.concat([headerDigest, Buffer.from([last ? 1 : 0])]))
      opener.setAuthTag(piece.subarray(plainLength))
      let plain
      try {
        plain = Buffer.concat([opener.update(piece.subarray(0, plainLength)), opener.final()])
      } catch {
        throw new UnlockError(`This file was changed after it was locked (part ${index + 1} of ${pieces}).`)
      }
      write(plain)
    }
    return { createdAt: oneLine(header.createdAt), name: oneLine(path.basename(String(header.name || ''))), plainBytes: header.plainBytes, sha256: whole.digest('hex') }
  } finally {
    fs.closeSync(fd)
  }
}

// What the file says about itself is shown to a person: no line of its own, no screen codes.
const oneLine = (value) => String(value || '').replace(/[^\x20-\x7e]+/g, ' ').slice(0, 120)

function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.resolve('')
  return new Promise((resolve) => {
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
    const prompt = readline.createInterface({ input: process.stdin, output: silent, terminal: true })
    process.stderr.write(question)
    prompt.question('', (answer) => { prompt.close(); process.stderr.write('\n'); resolve(answer) })
  })
}

// Opens into `<out>.part` and gives it the asked name only when it is whole and on the disk. The name is taken first with an
// empty file, so a file that is already there is never replaced.
function unlockTo(lockedPath, key, passphrase, outPath) {
  // Windows would write to a hidden stream of the file before the colon.
  if (/[:*?"<>|]/.test(path.basename(outPath))) throw new UnlockError('Choose a file name without : * ? " < > |')
  const partPath = `${outPath}.part`
  const taken = (file, words) => {
    try { return fs.openSync(file, 'wx') } catch (error) { throw error.code === 'EEXIST' ? new UnlockError(`${path.basename(file)} ${words}`) : error }
  }
  const name = taken(outPath, 'already exists. Choose another name.')
  fs.closeSync(name)
  let part = null
  let opened = false
  let done = false
  try {
    part = taken(partPath, 'is left from an earlier run. Delete it and try again.')
    opened = true
    const result = unlockBackup(lockedPath, key, passphrase, (plain) => fs.writeFileSync(part, plain))
    if (fs.fstatSync(part).size !== result.plainBytes) throw new UnlockError('The opened file could not be written completely. Is the disk full?')
    fs.fsyncSync(part)
    fs.closeSync(part)
    part = null
    fs.renameSync(partPath, outPath)
    done = true
    return result
  } finally {
    if (part !== null) fs.closeSync(part)
    if (!done) for (const file of opened ? [partPath, outPath] : [outPath]) fs.rmSync(file, { force: true })
  }
}

async function main(argv) {
  const check = argv[0] === '--check'
  const args = check ? argv.slice(1) : argv
  if (args.length !== (check ? 2 : 3) || args.some((arg) => arg.startsWith('--'))) {
    process.stderr.write('Usage: backup-unlock.mjs <locked-file> <private-key.pem> <out-file>\n       backup-unlock.mjs --check <locked-file> <private-key.pem>\n')
    return 2
  }
  const [lockedPath, keyPath, outPath] = args
  try {
    const key = fs.readFileSync(keyPath, 'utf8')
    const passphrase = process.env.BACKUP_KEY_PASSPHRASE || (/ENCRYPTED/.test(key) ? await askHidden('Passphrase of the key (not shown): ') : '')
    const result = check ? unlockBackup(lockedPath, key, passphrase, () => {}) : unlockTo(lockedPath, key, passphrase, outPath)
    process.stdout.write(`SHA-256 of the locked file: ${result.sha256}\nOpened. Nothing changed since it was locked.${check ? ' Nothing was written.' : ''} The file says: backup of ${result.createdAt}, ${result.plainBytes} bytes${result.name ? ` (${result.name})` : ''}.\n`)
    return 0
  } catch (error) {
    process.stderr.write(`backup-unlock: ${error instanceof UnlockError ? error.message : `${error?.path ? `${path.basename(String(error.path))}: ` : ''}${error?.code || error?.name || 'unknown error'}`}\n`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2))
