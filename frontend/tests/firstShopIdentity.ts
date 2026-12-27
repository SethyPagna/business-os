// The first shop as tests see it: cloudflare/wrangler.toml's [vars], resolved by
// the Worker's own resolver and read back as the page reads the document block.
import fs from 'node:fs'
import * as worker from '../../cloudflare/src/lib/clientIdentity.ts'
import { parseClientIdentity } from '../src/app/clientIdentity.ts'

const config = fs.readFileSync(new URL('../../cloudflare/wrangler.toml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const start = config.search(/^\[vars\]\s*$/m)
if (start < 0) throw new Error('cloudflare/wrangler.toml has no [vars] table')
const vars: Record<string, string> = {}
for (const line of config.slice(start).split('\n').slice(1)) {
  if (line.startsWith('[')) break
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line)
  if (match) vars[match[1]] = match[2]
}

export const firstShopWorkerIdentity = worker.resolveClientIdentity(vars)
export const firstShopIdentity = parseClientIdentity(JSON.parse(worker.clientIdentityJson(firstShopWorkerIdentity)))
