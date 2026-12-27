#!/usr/bin/env node
// Makes a one-time sign-in link for an administrator who is locked out. Run on your own computer:
//   node ops/scripts/admin-way-back.mjs https://admin.example.com
// It prints the private link and its fingerprint once. The fingerprint goes into the admin-way-back task of the Ops
// workflow, which puts it into the database (ops-admin-way-back.mjs). No network, no key, no file.

import crypto from 'node:crypto'
import { isMain } from './ops-common.mjs'

const ADDRESS = /^https?:\/\/(\[::1\]|[a-z0-9-]+(\.[a-z0-9-]+)*)(:[0-9]{1,5})?\/?$/i
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

// The address the link starts with, or null. The app shows the sign-in page only on an admin. host or on this computer
// (frontend/src/app/pathRouting.ts isAdminHostname); anywhere else the link would open the shop page.
export function adminOrigin(address) {
  if (typeof address !== 'string' || !ADDRESS.test(address)) return null
  let url
  try {
    url = new URL(address)
  } catch {
    return null
  }
  if (LOCAL_HOSTS.has(url.hostname)) return url.origin
  return url.protocol === 'https:' && url.hostname.startsWith('admin.') ? url.origin : null
}

export function makeWayBack(origin, randomBytes = crypto.randomBytes) {
  const token = randomBytes(32).toString('base64url')
  return {
    link: `${origin}/#access_token=${token}&type=recovery`,
    fingerprint: crypto.createHash('sha256').update(token, 'utf8').digest('hex'),
  }
}

export function run(args, out) {
  const origin = args.length === 1 ? adminOrigin(args[0]) : null
  if (!origin) {
    out('Give the address of your admin page and nothing more, for example:')
    out('  node ops/scripts/admin-way-back.mjs https://admin.example.com')
    out('It must start with https://admin. and have nothing after the name. On this computer, http://localhost also works.')
    return 1
  }
  const { link, fingerprint } = makeWayBack(origin)
  out('PRIVATE LINK. Keep it to yourself, like a password. Do not send it to anyone or type it into the run.')
  out(link)
  out('')
  out('FINGERPRINT. Type this into the admin-way-back run. It may be public: nobody can sign in with it.')
  out(fingerprint)
  out('')
  out('Next: run admin-way-back with apply ticked. When it passes, open the link in a private window within 60 minutes.')
  out('The link is shown only now. If you lose it, run this again.')
  return 0
}

if (isMain(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), (line) => process.stdout.write(`${line}\n`))
}
