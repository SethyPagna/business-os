'use strict'
// Test databases that can be set back to a kept copy, so that one finished copy serves many cases. Require this before any
// other harness: each takes node:sqlite's DatabaseSync as it is when loaded.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const sqlite = require('node:sqlite')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'db-copy-'))
process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* a file still open */ } })
const Real = sqlite.DatabaseSync
let files = 0
const nextFile = () => path.join(scratch, `${files += 1}.sqlite`)

/** A DatabaseSync whose contents can be exchanged under the hands of whoever holds it. */
class Rewindable {
  constructor(...args) { this.inner = new Real(...args) }
  prepare(sql) {
    let on = null
    let statement = null
    const settings = []
    const current = () => {
      if (on !== this.inner) {
        on = this.inner
        statement = on.prepare(sql)
        for (const [method, args] of settings) statement[method](...args)
      }
      return statement
    }
    current()
    return new Proxy({}, { get: (_, method) => (...args) => {
      if (String(method).startsWith('set')) settings.push([method, args])
      return current()[method](...args)
    } })
  }
  exec(sql) { return this.inner.exec(sql) }
  get isTransaction() { return this.inner.isTransaction }
  close() { this.inner.close() }
  /** Keeps the contents as they are now; answers what `rewind` takes. */
  async keep() {
    const file = nextFile()
    await sqlite.backup(this.inner, file)
    return file
  }
  rewind(kept) {
    const own = nextFile()
    fs.copyFileSync(kept, own)
    this.inner.close()
    if (this.own) fs.rmSync(this.own, { force: true })
    this.own = own
    this.inner = new Real(own)
    this.inner.exec('PRAGMA synchronous = OFF')
  }
}

sqlite.DatabaseSync = Rewindable

module.exports = { DatabaseSync: Rewindable }
