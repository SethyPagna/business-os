#!/usr/bin/env node
// Provision a NEW client database from the schema baseline instead of the chain.
//
//   node ops/scripts/client/provision-database.mjs --local <file.sqlite>
//       Applies cloudflare/baseline/schema-0269.sql to an EMPTY local SQLite file,
//       writes the d1_migrations stamp (every migration file through 0269) and the
//       new shop's read switches (NEW_SHOP_SWITCHES in client_baseline.cjs), and
//       asserts the sqlite_master fingerprint equals a schema-only replay of the
//       chain and that no row exists beyond the seeds and that one. All or nothing.
//       Refuses any database that is not empty.
//
//   node ops/scripts/client/provision-database.mjs --remote --database <name> --config <wrangler.toml>
//       PRINTS the exact commands. Executes nothing: this file imports no
//       process-spawning or network module (a test pins that). Steps marked WRITE
//       change the named database and need the owner's explicit approval; steps
//       marked READ are SELECT-only.
//
//   --emit-stamp-sql                   print the d1_migrations stamp and the read switches row as SQL (for the remote plan)
//   --emit-switches-sql                print the read switches row alone, for a shop that lacks it
//   --verify-schema-json <file>        compare a saved `d1 execute --json` run of the schema query with the baseline fingerprint
//   --verify-flags-json <file>         compare a saved run of `SELECT key, value FROM system_flags` with a new shop's rows
//
// Why baseline + stamp: docs/setup/migrations-multi-client.md.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..', '..', '..')
const base = require(path.join(root, 'cloudflare', 'scripts', 'harness', 'client_baseline.cjs'))
const Database = require(path.join(root, 'cloudflare', 'node_modules', 'better-sqlite3'))

function arg(name) {
  const at = process.argv.indexOf(name)
  return at < 0 ? null : process.argv[at + 1]
}
const has = (name) => process.argv.includes(name)

function die(message) {
  console.error(message)
  process.exit(1)
}

const through = Number(arg('--through') || base.DEFAULT_THROUGH)
const baselineFile = arg('--baseline') || base.baselinePath(through)

/** Current chain build; the baseline on disk must equal it byte for byte. */
function loadBuilt() {
  if (!fs.existsSync(baselineFile)) die(`baseline missing: ${baselineFile}\nbuild it: node ops/scripts/client/build-baseline.mjs`)
  const baselineSql = fs.readFileSync(baselineFile, 'utf8')
  const built = base.buildBaseline({ through })
  if (baselineSql !== built.text) die(`baseline is stale against the migration chain: ${baselineFile}\nrebuild it: node ops/scripts/client/build-baseline.mjs`)
  return { baselineSql, built }
}

function stampSql(names) {
  // The switches row goes in the same file as the stamp, so one upload writes both; the plan's check reads it back.
  // The refusal stands first: nothing is written before it, even if an upload were not all or nothing.
  return [base.REFUSE_FILLED_SHOP_SQL, base.D1_MIGRATIONS_DDL + ';',...names.map((n) => `INSERT INTO d1_migrations (name) VALUES ('${n}');`), base.flagInsertSql(base.newShopSwitchRow()), ''].join('\n')
}

/** The read switches row alone, for a shop whose stamp file lost its last line. A plain INSERT: it never overwrites. */
function switchesSql() {
  return [base.REFUSE_FILLED_SHOP_SQL, base.flagInsertSql(base.newShopSwitchRow()), ''].join('\n')
}

function localMode(file) {
  const { baselineSql, built } = loadBuilt()
  const existed = fs.existsSync(file)
  // Looked at read-only first: opening for writing folds a write-ahead log into the file, even for a refused one.
  if (existed) {
    let reader
    try {
      reader = new Database(file, { readonly: true })
      base.assertEmptyDatabase(reader)
    } catch (error) {
      reader?.close()
      die(`provisioning failed, nothing was written: ${error.message}`)
    }
    reader.close()
  }
  const db = new Database(file)
  try {
    base.provision(db, { baselineSql, stampNames: built.stampNames, expectedFingerprint: built.fingerprint, switchRow: base.newShopSwitchRow() })
  } catch (error) {
    db.close()
    if (!existed) fs.rmSync(file, { force: true })
    die(`provisioning failed, nothing was written: ${error.message}`)
  }
  const census = base.rowCensus(db)
  db.close()
  console.log(`provisioned ${file}`)
  console.log(`schema fingerprint ${built.fingerprint} equals a schema-only replay of the chain through ${String(through).padStart(4, '0')}`)
  console.log(`stamped ${built.stampNames.length} migrations (${built.stampNames[0]} .. ${built.stampNames[built.stampNames.length - 1]})`)
  console.log(`rows: ${JSON.stringify(census)}`)
  console.log('next: the normal chain applies 0270 and later; client settings come from the client config, not from a migration.')
  console.log(GUARD_NOTE)
}

// 0313 aborts the run above 500 products or 5000 lots or entries to round. It cannot trip here: this script
// refuses any database that is not empty, so 0313 meets empty products, lots and cost entries.
const GUARD_NOTE = 'note: 0313_cost_4dp_repair aborts above 500 products or 5000 lots or cost entries needing rounding; this database was empty, so it cannot trip. Load the first catalogue only after `migrations apply` has finished.'

// The values are pasted into a shell as typed, so only characters no shell reads as anything else pass.
const SAFE_DATABASE = /^(?!-)[A-Za-z0-9_-]{1,63}$/
const SAFE_CONFIG = /^(?!-)[A-Za-z0-9._\-/\\:]+$/

function remoteArguments() {
  const given = process.argv.slice(2)
  if (given.some((a) => /^--(database|config)=/.test(a))) die('--database and --config take their value after a space, not after an equals sign.')
  if (['--database', '--config'].some((name) => given.indexOf(name) !== given.lastIndexOf(name))) die('Give --database and --config once each.')
  // The printed stamp command takes neither, and a --baseline value is pasted unchecked.
  if (given.some((a) => /^--(through|baseline)(=|$)/.test(a))) die('--remote prints the plan for the shipped baseline only: do not give --through or --baseline with it.')
  const database = arg('--database')
  if (database == null) die('--remote needs --database <name>')
  if (!SAFE_DATABASE.test(database)) die('--database must be 1 to 63 of the characters A-Z a-z 0-9 _ - and must not start with -.')
  const config = arg('--config')
  if (config == null) die('--remote needs --config <the client\'s wrangler file>: without it every command would use this folder\'s config, which belongs to another shop')
  if (!SAFE_CONFIG.test(config)) die('--config must be a path of letters, digits and . _ - / \\ : only, not empty and not starting with -.')
  // Forward slashes: an unquoted backslash is an escape in Bash.
  const slashed = config.replace(/\\/g, '/')
  // wrangler reads a file with any other ending as empty.
  if (!slashed.endsWith('.toml')) die('--config must end in .toml.')
  const notices = checkConfig(database, slashed)
  return { database, config: slashed, notices }
}

// The lines of a wrangler file without their comments; a # inside quotes stays.
const tomlLines = (text) => text.split(/\r?\n/).map((l) => l.match(/^(?:[^"'#]|"(?:\\.|[^"\\])*"|'[^']*'|["'].*)*/)[0])

// Every line that mentions the key: its value, or null when the line is not one plain quoted value.
function tomlEntries(lines, key) {
  const mentions = new RegExp(`\\b${key}\\b`)
  const plain = new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*=\\s*(?:"([^"\\\\]*)"|'([^']*)')\\s*$`)
  return lines.filter((l) => mentions.test(l)).map((l) => {
    const found = l.match(plain)
    return found ? found[1] ?? found[2] : null
  })
}

// The repository's own values, read loosely so that inline tables count too.
function ownValues(texts, key) {
  const pair = new RegExp(`\\b${key}\\b["']?\\s*=\\s*(["'])(.*?)\\1`, 'g')
  return texts.flatMap((text) => tomlLines(text).flatMap((l) => [...l.matchAll(pair)].map((m) => m[2].toLowerCase())))
}

// Domains and hosts everyone shares, so holding one does not make a file the first shop's.
const PUBLIC_HOSTS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'proton.me', 'protonmail.com', 'accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'api.resend.com'])

const URLS = /[a-z][a-z0-9+.-]*:\/\/[^\s<>]*/g
const EMAILS = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/g
const CLIENT_IDS = /[a-z0-9_-]+\.apps\.googleusercontent\.com/g
const HOSTS = /[a-z0-9_-]+(?:\.[a-z0-9_-]+)+/g
const ORG_KEY = /ORGANIZATION|ORGANISATION|SHOP_NAME|MEMBERSHIP_PREFIX/i
const found = (text, pattern) => text.match(pattern) || []

// Every quoted value of the lines, lower case, with the key it sits under (an array keeps its key over several lines).
function quotedValues(lines) {
  const values = []
  let key = ''
  let openArrays = 0
  for (const line of lines) {
    // A table header's own quoted part must not be blamed on the key above it.
    if (!openArrays && /^\s*\[/.test(line)) key = 'a table header'
    const bare = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '')
    openArrays += bare.split('[').length - bare.split(']').length
    for (const [, basic, literal, bare, assigns] of line.matchAll(/(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([A-Za-z0-9_-]+))(\s*=)?/g)) {
      const quoted = basic ?? literal
      if (assigns) key = bare ?? (/^[A-Za-z0-9_-]+$/.test(quoted) ? quoted : 'a quoted key')
      else if (quoted !== undefined) values.push({ key, value: quoted.toLowerCase() })
    }
  }
  return values
}

// What identifies the shop whose files these are, found by the kind of value so that a new key counts too.
function identityOf(texts) {
  const own = { addresses: new Set(), domains: new Set(), hosts: new Set(), clientIds: new Set(), names: new Set() }
  const host = (name) => { if (!PUBLIC_HOSTS.has(name)) own.hosts.add(name) }
  for (const text of texts) {
    const lines = tomlLines(text)
    for (const { key, value } of quotedValues(lines)) {
      if (ORG_KEY.test(key) && value.trim()) own.names.add(value.trim())
      for (const [, authority] of value.matchAll(/:\/\/(?:[^/?#\s@]*@)?([^/?#\s:]+)/g)) found(authority, HOSTS).forEach(host)
      for (const address of found(value.replace(URLS, ' '), EMAILS)) {
        own.addresses.add(address)
        const domain = address.split('@')[1]
        if (!PUBLIC_HOSTS.has(domain)) own.domains.add(domain)
        // A mail domain is the shop's own host even when no own URL names it.
        host(domain)
      }
      for (const id of found(value, CLIENT_IDS)) own.clientIds.add(id)
    }
    // Routes name hosts without a scheme.
    const whole = lines.join('\n')
    for (const [, routes] of whole.matchAll(/\broutes?\s*=\s*(\[[^\]]*\]|"[^"\n]*"|'[^'\n]*')/g)) found(routes.toLowerCase(), HOSTS).forEach(host)
    for (const [, , , route] of whole.matchAll(/\b(pattern|zone_name)["']?\s*=\s*(["'])(.*?)\2/g)) found(route.toLowerCase(), HOSTS).forEach(host)
  }
  return own
}

// Refuses a client file that carries the first shop's identity; returns the notices the plan must show.
function checkIdentity(lines, ownTexts) {
  const own = identityOf(ownTexts)
  const sharedDrive = ownValues(ownTexts, 'GOOGLE_DRIVE_CLIENT_ID')
  const notices = new Set()
  const refuse = (key, kind, advice) => die(`--config: ${key}: ${kind} of this repository's own files. A new client ${advice}.`)
  // Only for settings the Worker runs without; its two URL settings it needs, so a host refusal never offers this.
  const orLeaveOut = (own) => `uses its own ${own}, or leaves the key out`
  for (const { key, value } of quotedValues(lines)) {
    for (const address of found(value.replace(URLS, ' '), EMAILS)) {
      if (own.addresses.has(address)) refuse(key, 'an email address', orLeaveOut('sender address'))
      if (own.domains.has(address.split('@')[1])) refuse(key, 'an email domain', orLeaveOut('sender address'))
    }
    for (const id of found(value, CLIENT_IDS)) {
      // The owner's decision: the Drive client belongs to the platform owner, and each shop connects its own Drive.
      if (key === 'GOOGLE_DRIVE_CLIENT_ID' && sharedDrive.includes(id)) notices.add(`NOTICE: ${key} equals this repository's own. This is allowed only by the owner's decision that shops may share the Drive client.`)
      else if (own.clientIds.has(id)) refuse(key, 'a Google client id', orLeaveOut('sign-in client'))
    }
    // Not the other way round: without a public suffix list, the parent of an own subdomain may be anyone's.
    // Under workers.dev only the full host is compared.
    const ourHost = (name) => own.hosts.has(name) || [...own.hosts].some((h) => !/(^|\.)workers\.dev$/.test(h) && name.endsWith(`.${h}`))
    if (found(value, HOSTS).some(ourHost)) refuse(key, 'a host', 'sets its own address here')
    // Only under such keys: a Worker or binding name is the same code name in every account.
    if (ORG_KEY.test(key) && own.names.has(value.trim())) refuse(key, 'the organisation name or address word', orLeaveOut('name and address word'))
  }
  return [...notices]
}

// The plan is only as safe as the file it names, so open it: a slip here sends writes to another shop.
function checkConfig(database, config) {
  const cloudflare = path.join(root, 'cloudflare')
  let file, text
  try {
    // The D1 commands run from cloudflare/, so a relative path is read from there.
    file = fs.realpathSync.native(path.resolve(cloudflare, config))
    text = fs.readFileSync(file, 'utf8')
  } catch {
    die('--config: the file does not exist or cannot be read (a relative path is read from the cloudflare/ directory).')
  }
  const own = [cloudflare, path.join(cloudflare, 'console')]
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir).filter((name) => /^wrangler.*\.toml$/i.test(name)).map((name) => fs.realpathSync.native(path.join(dir, name))))
  if (own.includes(file)) die('--config is one of this repository\'s own wrangler files: use the new client\'s own file.')
  const ownTexts = own.map((name) => fs.readFileSync(name, 'utf8'))
  if (ownValues(ownTexts, 'database_name').includes(database.toLowerCase())) die('--database is a database of this repository\'s own files: a new client has its own database.')

  // Without its own account_id the credentials choose the account, and the printed wrapper supplies this repository's.
  const lines = tomlLines(text)
  const accounts = tomlEntries(lines, 'account_id')
  if (accounts.some((id) => !/^[0-9a-f]{32}$/i.test(id ?? ''))) die('--config has an account_id that is not 32 hex characters.')
  const table = lines.findIndex((l) => /^\s*\[/.test(l))
  if (!tomlEntries(table < 0 ? lines : lines.slice(0, table), 'account_id').length) die('--config has no account_id at the top: a new client\'s file must name the client\'s own account.')
  const ourAccounts = ownValues(ownTexts, 'account_id')
  if (accounts.some((id) => ourAccounts.includes(id.toLowerCase()))) die('--config has the same account_id as this repository\'s wrangler.toml: a new client never lives in that account.')

  const ids = tomlEntries(lines, 'database_id')
  const names = tomlEntries(lines, 'database_name')
  if ([...ids, ...names].includes(null)) die('--config has a database_id or database_name that is not one plain quoted value on its own line.')
  if (lines.some((l) => /"""|'''|\\[uUx]/.test(l))) die('--config has triple quotes or a \\u or \\x escape, which this check cannot read: write plain quoted values.')
  const holds = (values, key) => {
    const ours = ownValues(ownTexts, key)
    return values.some((v) => ours.includes(v.toLowerCase()))
  }
  if (holds(ids, 'database_id') || holds(names, 'database_name')) die('--config names a database of this repository\'s own files: a new client has its own database.')
  if (!names.includes(database)) die('--config does not list the --database name as a database_name: check that both belong to the new client.')
  return checkIdentity(lines, ownTexts)
}

function remotePlan(database, config, notices) {
  const target = `--remote --config ${config}`
  const w = `wrangler d1 execute ${database} ${target}`
  const rel = path.relative(path.join(root, 'cloudflare'), baselineFile).replace(/\\/g, '/')
  const names = base.chainFiles({ through })
  console.log(`PLAN ONLY. Nothing below has been run.
Steps marked WRITE change the database and need the owner's explicit approval; READ steps are SELECT-only.
Run the D1 commands through the approved ops path from the cloudflare/ directory (the wrapper adds the credentials);
run the node commands from the repo root.
A relative --config path is read from the cloudflare/ directory.
Write <tmp> as an absolute path: the node commands and the D1 commands run from different folders.
Run every line that uses > in Git Bash or PowerShell 7: Windows PowerShell 5.1 writes such a file as UTF-16, which the next command cannot read.
Target database: ${database}   config: ${config}${notices.map((n) => `\n${n}`).join('')}

0. READ   the database must be empty (expect zero rows):
   ${w} --json --command "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"

1. WRITE  apply the schema baseline and the ${base.SEED_ROWS.length} seed rows (${rel}):
   ${w} --file ${rel}

2. WRITE  stamp the ledger with ${names.length} migration names (${names[0]} .. ${names[names.length - 1]}) and store the new shop's read switches:
   node ops/scripts/client/provision-database.mjs --emit-stamp-sql > <tmp>/stamp-${String(through).padStart(4, '0')}.sql
   ${w} --file <tmp>/stamp-${String(through).padStart(4, '0')}.sql
   If this ends with UNIQUE constraint failed: system_flags.key, the database is not new; stop, nothing was written.

3. READ   the schema fingerprint must match the baseline (expect MATCH):
   ${w} --json --command "${base.SCHEMA_SELECT_SQL.replace(/"/g, '\\"')}" > <tmp>/schema.json
   node ops/scripts/client/provision-database.mjs --verify-schema-json <tmp>/schema.json

4. READ   the seed rows and read switches, before the first account or branch is made (expect MATCH):
   ${w} --json --command "SELECT key, value FROM system_flags ORDER BY key" > <tmp>/flags.json
   node ops/scripts/client/provision-database.mjs --verify-flags-json <tmp>/flags.json
   Run step 5 and then this step again only when the one difference is: read_switches is missing. If the read failed, run this step again; for anything else stop and do not use this database.

5. WRITE  only when step 4's one difference is that read_switches is missing: write that row alone. It refuses a filled shop and never overwrites a row.
   node ops/scripts/client/provision-database.mjs --emit-switches-sql > <tmp>/switches.sql
   ${w} --file <tmp>/switches.sql
   The file holds:
${switchesSql().trim().replace(/^/gm, '   ')}

6. READ   rows (expect ${names.length}, then all zero):
   ${w} --json --command "SELECT COUNT(*) AS stamped FROM d1_migrations"
   ${w} --json --command "SELECT (SELECT COUNT(*) FROM fees) fees, (SELECT COUNT(*) FROM organizations) organizations, (SELECT COUNT(*) FROM user_aliases) user_aliases, (SELECT COUNT(*) FROM customers) customers, (SELECT COUNT(*) FROM products) products, (SELECT COUNT(*) FROM sales) sales, (SELECT COUNT(*) FROM settings) settings"

7. WRITE  apply 0270 and later only:
   wrangler d1 migrations apply ${database} ${target}
${GUARD_NOTE}`)
}

function verifySchemaJson(file) {
  const { built } = loadBuilt()
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rows = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((entry) => entry.results || [])
  if (!rows.length) die('no rows in the saved result: was the schema query run with --json against the right database?')
  const remote = rows.map((r) => ({ type: r.type, name: r.name, tbl_name: r.tbl_name, sql: r.sql }))
  const actual = base.fingerprint(remote)
  if (actual === built.fingerprint) {
    console.log(`MATCH ${actual} (${remote.length} objects)`)
    return
  }
  const want = new Map(built.objects.map((o) => [`${o.type} ${o.name}`, o.sql]))
  const got = new Map(remote.map((o) => [`${o.type} ${o.name}`, o.sql]))
  const missing = [...want.keys()].filter((k) => !got.has(k))
  const extra = [...got.keys()].filter((k) => !want.has(k))
  const differing = [...want.keys()].filter((k) => got.has(k) && got.get(k) !== want.get(k))
  console.error(`MISMATCH expected ${built.fingerprint}, found ${actual}`)
  console.error(`missing ${missing.length}: ${missing.slice(0, 10).join(', ')}`)
  console.error(`extra ${extra.length}: ${extra.slice(0, 10).join(', ')}`)
  console.error(`differing ${differing.length}: ${differing.slice(0, 10).join(', ')}`)
  process.exit(1)
}

function verifyFlagsJson(file) {
  let rows = []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    rows = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((entry) => entry.results || []).filter((r) => typeof r.key === 'string')
  } catch { /* a missing, empty or unreadable file is a failed read */ }
  // Never "a row is missing" here: that sentence sends the reader to write one.
  if (!rows.length) die('the read failed: no rows')
  const differences = base.newShopFlagDifferences(rows)
  if (!differences.length) {
    console.log('MATCH the seed rows and read switches are those of a new shop')
    return
  }
  console.error(`MISMATCH\n${differences.join('\n')}`)
  process.exit(1)
}

if (has('--emit-stamp-sql')) process.stdout.write(stampSql(base.chainFiles({ through })))
else if (has('--emit-switches-sql')) process.stdout.write(switchesSql())
else if (arg('--verify-flags-json')) verifyFlagsJson(arg('--verify-flags-json'))
else if (arg('--verify-schema-json')) verifySchemaJson(arg('--verify-schema-json'))
else if (has('--remote')) {
  const { database, config, notices } = remoteArguments()
  remotePlan(database, config, notices)
} else if (arg('--local')) localMode(path.resolve(arg('--local')))
else die('usage: provision-database.mjs --local <file.sqlite> | --remote --database <name> --config <wrangler.toml> | --emit-stamp-sql | --emit-switches-sql | --verify-schema-json <file> | --verify-flags-json <file>')
