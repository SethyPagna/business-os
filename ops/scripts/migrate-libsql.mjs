#!/usr/bin/env node
// The database updates of cloudflare/migrations on Turso, for a release or a rehearsal. `list` names what is waiting; `apply`
// applies it, each file with its ledger row in one transaction. Keys: see deploy-kit/libsql.cjs. File names are public.

import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const libsql = createRequire(import.meta.url)('./deploy-kit/libsql.cjs')
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cloudflare', 'migrations')
const command = process.argv[2]

try {
  if (command === 'list') for (const name of await libsql.pendingMigrations({ dir, env: process.env })) process.stdout.write(`waiting: ${name}\n`)
  else if (command === 'apply') for (const name of await libsql.applyMigrations({ dir })) process.stdout.write(`applied: ${name}\n`)
  else throw new libsql.TursoError('Use: migrate-libsql.mjs list | apply')
} catch (error) {
  process.stdout.write(`${error instanceof libsql.TursoError ? error.message : 'The database update failed.'}\n`)
  process.exitCode = 1
}
