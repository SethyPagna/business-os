// Permission catalog parity: the Worker's per-action checks and the role editor's rows must describe the
// same set of permissions. A row the Worker never checks is a fake control; a Worker check with no row is a
// permission an administrator can never switch off. Every difference must be listed here with its reason,
// and a listing that stops being true fails too, so an exception cannot outlive its cause.
//
//   Worker action  (section:action)  -> needs an editor row, or a reason in ALWAYS_REFUSED / SECTION_LEVEL
//   Editor row     (section:action)  -> needs a Worker check, or a place in BROWSER_ONLY
//   Editor key     (top-level)       -> needs a Worker check, or a place in BROWSER_ONLY / PENDING_OWNER / MASTER_KEY
//   Worker key     (top-level)       -> needs an editor key, or a reason in WORKER_ONLY_KEYS
//
// Worker actions are read from the comment-free emit of every cloudflare/src file: each literal
// getActionTier/isActionBlocked(user, 'section', 'action') call (under its own name or an import or local alias),
// plus the call sites whose section or action is a variable (DYNAMIC_SITES) and the literals passed to the
// registered wrappers (WRAPPERS). A variable call site, a wrapper call with a variable, or a use of either helper
// other than a direct call fails, so a new one cannot slip in.
//
// Each editor row's Review outcome is also compared with how the Worker's getActionTier gates treat a
// Review caller (passesPartial): a row cannot show Hidden where the Worker only stops 'none', nor Allowed
// where every gate demands Full Access.
//
// Run: node scripts/test-permission-catalog-parity-pure.cjs [--table]
// Test-only override: PARITY_REPO_ROOT points at a copy of the tree (used to prove the test goes RED).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const ROOT = process.env.PARITY_REPO_ROOT ? path.resolve(process.env.PARITY_REPO_ROOT) : path.join(__dirname, '..', '..')
const WORKER = path.join(ROOT, 'cloudflare', 'src')
const SHOW_TABLE = process.argv.includes('--table')

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log('PASS', name)
  } catch (error) {
    failed += 1
    console.log('FAIL', name)
    console.log(String(error.message).split('\n').map((line) => `     ${line}`).join('\n'))
  }
}

// ---------------------------------------------------------------------------
// Source readers
// ---------------------------------------------------------------------------
// The emit drops every comment, so a call named in a comment is never read as a check, and every plain string is
// single-quoted, so 'archive' and "archive" read alike.
const emit = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file,
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true, jsx: ts.JsxEmit.Preserve },
}).outputText.replace(/"([^"'`\\\n]*)"/g, "'$1'")

const loadModule = (file) => {
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const module = { exports: {} }
  new Function('module', 'exports', js)(module, module.exports)
  return module.exports
}

const workerFiles = []
;(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) workerFiles.push(full)
  }
})(WORKER)
const rel = (file) => path.relative(WORKER, file).split(path.sep).join('/')
const collapse = (text) => text.replace(/\s+/g, ' ').trim()

// Only a file that names a permission helper (or is a lookup table) can hold a check; emit just those, once.
const CHECK_CALLEES = 'hasPermission|hasAnyPermission|getPermissionTier|getActionTier|isActionBlocked|isReviewRequired|denyUnless|requireReadKey|requirePermission|requireKey|getMergedPermissions|parsePermissions'
// Keys enforced through a lookup table rather than a call carrying the key.
const TABLE_FILES = ['routes/settings.ts', 'lib/productWrites.ts', 'lib/acquisitionCostAccess.ts']
const mentionsCheck = new RegExp(`\\b(?:${CHECK_CALLEES})\\b`)
const workerText = new Map()
for (const file of workerFiles) {
  if (TABLE_FILES.includes(rel(file)) || mentionsCheck.test(fs.readFileSync(file, 'utf8'))) workerText.set(rel(file), emit(file))
}

// ---------------------------------------------------------------------------
// Worker actions
// ---------------------------------------------------------------------------
const HELPERS = ['getActionTier', 'isActionBlocked']
const LITERAL_ARGS = /^\(\s*[^,()]+(?:\([^()]*\))?\s*,\s*'([a-z_]+)'\s*,\s*'([a-z_]+)'\s*\)/
const HELPERS_FILE = 'lib/permissions.ts'
const IMPORT_CLAUSE = /import\s*(?:type\s*)?\{[^}]*\}\s*from\s*'[^']*';?/g
const ALIAS_DECLARATION = /\b(?:const|let|var)\s+(\w+)\s*=\s*(getActionTier|isActionBlocked)\b(?!\s*\()/g

// The names a file calls the two helpers by: their own, an import alias, or a local alias.
function calleeNames(text) {
  const names = new Map(HELPERS.map((name) => [name, name]))
  for (const clause of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'[^']*'/g)) {
    for (const part of clause[1].split(',')) {
      const [original, alias] = part.trim().split(/\s+as\s+/)
      if (alias && HELPERS.includes(original.trim())) names.set(alias.trim(), original.trim())
    }
  }
  for (const declaration of text.matchAll(ALIAS_DECLARATION)) names.set(declaration[1], declaration[2])
  return names
}
const calleePattern = (names) => new RegExp(`\\b(${[...names.keys()].join('|')})\\s*\\(`, 'g')

function snippetAt(text, open) {
  let depth = 0
  for (let i = open; i < text.length && i < open + 400; i += 1) {
    if (text[i] === '(') depth += 1
    else if (text[i] === ')' && --depth === 0) return collapse(text.slice(open, i + 1))
  }
  return collapse(text.slice(open, open + 160))
}

// Whether a Review caller gets past one getActionTier call: true when only 'none' stops it or it queues,
// false when the call demands Full Access (or the result is tested for it, or a 'review' branch refuses with 403),
// null when the result is used some other way.
function passesPartial(text, callStart, callEnd) {
  const compare = /^\s*(===|!==)\s*'(none|full|review|view)'/.exec(text.slice(callEnd, callEnd + 40))
  if (compare) {
    if (compare[2] === 'full') return false
    if (compare[2] === 'none') return true
    return compare[2] === 'review' && compare[1] === '===' ? true : null
  }
  const assigned = /(?:const|let)\s+(\w+)\s*=\s*$/.exec(text.slice(Math.max(0, callStart - 60), callStart))
  if (!assigned) return null
  const name = assigned[1]
  const after = text.slice(callEnd, callEnd + 1500)
  if (new RegExp(`\\b${name}\\s*!==\\s*'full'`).test(after)) return false
  if (new RegExp(`\\b${name}\\s*===\\s*'review'\\)\\s*\\{(?:(?!maybeQueueForReview|pending)[\\s\\S]){0,400}?\\b403\\b`).test(after)) return false
  return new RegExp(`\\b${name}\\s*(?:===|!==)\\s*'(?:none|review)'`).test(after) ? true : null
}

const literalPairs = new Map()
const partialSites = new Map()
const variableSites = []
const indirectUses = []
for (const [file, text] of workerText) {
  if (file === HELPERS_FILE) continue
  const names = calleeNames(text)
  for (const match of text.matchAll(calleePattern(names))) {
    const helper = names.get(match[1])
    const open = match.index + match[0].length - 1
    const literal = LITERAL_ARGS.exec(text.slice(open, open + 300))
    if (literal) {
      const pair = `${literal[1]}:${literal[2]}`
      literalPairs.set(pair, [...(literalPairs.get(pair) || []), file])
      if (helper === 'getActionTier') {
        partialSites.set(pair, [...(partialSites.get(pair) || []), { file, passes: passesPartial(text, match.index, open + literal[0].length) }])
      }
    } else {
      variableSites.push({ file, text: `${helper}${snippetAt(text, open)}` })
    }
  }
  const bare = text.replace(IMPORT_CLAUSE, '').replace(ALIAS_DECLARATION, '')
  for (const use of bare.matchAll(new RegExp(`\\b(${[...names.keys()].join('|')})\\b(?!\\s*\\()`, 'g'))) {
    indirectUses.push(`${file}: ${collapse(bare.slice(Math.max(0, use.index - 40), use.index + 60))}`)
  }
}

const quoted = (text, pattern) => [...text.matchAll(pattern)]
const sectionsReturnedBy = (text, name) => {
  const start = text.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `function ${name} not found`)
  const body = text.slice(start, text.indexOf('\n}', start))
  return [...body.matchAll(/return '([a-z_]+)'/g)].map((m) => m[1])
}
const textOf = (file) => {
  assert.ok(workerText.has(file), `${file} is not in cloudflare/src any more`)
  return workerText.get(file)
}

// Call sites whose section or action is a variable. `reach` names every pair the variable can take, read from
// the same file wherever the source states the set, so the list cannot be wrong about it.
const IMPORT_SECTIONS = (file) => () => sectionsReturnedBy(textOf(file), 'importActionSection').map((section) => `${section}:import`)
const SALE_BULK_ACTIONS = () => {
  const text = textOf('lib/saleBulkUpdate.ts')
  const pairs = []
  for (const name of ['actionKey', 'underlyingAction']) {
    const found = new RegExp(`const ${name} = [^;]*?\\? '([a-z_]+)' : '([a-z_]+)'`).exec(text)
    assert.ok(found, `lib/saleBulkUpdate.ts no longer picks ${name} between two literals`)
    pairs.push(`sales:${found[1]}`, `sales:${found[2]}`)
  }
  return pairs
}
// Wrappers that forward a literal action to getActionTier. Every call must pass literals the scan can read: a
// call with a variable would hide its action, and fails.
const WRAPPERS = {
  denyUnlessFullContactAction: { file: 'routes/contacts.ts', literal: /denyUnlessFullContactAction\(\s*c\s*,\s*'([a-z_]+)'\s*\)/g },
  requireAction: { file: 'routes/promotions.ts', literal: /requireAction\(\s*'([a-z_]+)'\s*,\s*'([a-z_]+)'\s*\)/g },
}
// An applier def's second grant: `permission: 'products', action: 'edit', alsoAction: 'supplier'` reaches products:supplier.
const alsoActionPairs = (text) => quoted(text, /permission:\s*'([a-z_]+)'[^{}]*?alsoAction:\s*'([a-z_]+)'/g).map((m) => `${m[1]}:${m[2]}`)
const DYNAMIC_SITES = [
  { file: 'lib/importEngine.ts', needle: "isActionBlocked(actor, section, 'import')", reach: IMPORT_SECTIONS('lib/importEngine.ts') },
  { file: 'routes/importJobs.ts', needle: "isActionBlocked(user, overrideSection, 'import')", reach: IMPORT_SECTIONS('routes/importJobs.ts') },
  {
    file: 'lib/reviewApprovalPermission.ts',
    needle: 'getActionTier(user, row.section, action)',
    reach: () => quoted(textOf('lib/reviewApprovalPermission.ts'), /'([a-z_]+):[a-z_]+:[a-z_]+':\s*'([a-z_]+)'/g).map((m) => `${m[1]}:${m[2]}`),
  },
  { file: 'lib/saleBulkUpdate.ts', needle: "getActionTier(user, 'sales', actionKey)", reach: SALE_BULK_ACTIONS },
  { file: 'lib/saleBulkUpdate.ts', needle: "getActionTier(user, 'sales', underlyingAction)", reach: SALE_BULK_ACTIONS },
  {
    file: 'lib/transferOperation.ts',
    needle: "getActionTier(user, payload.permission, 'transfer')",
    reach: () => quoted(textOf('lib/transferOperation.ts'), /payload\.permission === '([a-z_]+)'/g).map((m) => `${m[1]}:transfer`),
  },
  {
    file: 'lib/transferOperation.ts',
    needle: "getActionTier(user, permission, 'transfer')",
    reach: () => quoted(textOf('lib/transferOperation.ts'), /request\.kind === '[a-z-]+' \? '([a-z_]+)' : '([a-z_]+)'/g).flatMap((m) => [`${m[1]}:transfer`, `${m[2]}:transfer`]),
  },
  {
    file: 'lib/undoAppliers.ts',
    needle: 'getActionTier(user, applier.permission, applier.action)',
    reach: () => quoted(textOf('lib/undoAppliers.ts'), /permission:\s*'([a-z_]+)',\s*action:\s*'([a-z_]+)'/g).map((m) => `${m[1]}:${m[2]}`),
  },
  {
    file: 'lib/undoAppliers.ts',
    needle: 'getActionTier(user, applier.permission, applier.alsoAction)',
    reach: () => alsoActionPairs(textOf('lib/undoAppliers.ts')),
  },
  {
    file: 'routes/contacts.ts',
    needle: "getActionTier(c.get('user'), 'contacts', action)",
    reach: () => quoted(textOf('routes/contacts.ts'), WRAPPERS.denyUnlessFullContactAction.literal).map((m) => `contacts:${m[1]}`),
  },
  {
    file: 'routes/promotions.ts',
    needle: "getActionTier(c.get('user'), key, action)",
    reach: () => quoted(textOf('routes/promotions.ts'), WRAPPERS.requireAction.literal).map((m) => `${m[1]}:${m[2]}`),
  },
  {
    file: 'routes/files.ts',
    needle: "getActionTier(user, section, 'view')",
    reach: () => {
      const sections = /\[([^\]]*)\]\)?\.some\(\(section\)/.exec(textOf('routes/files.ts'))
      assert.ok(sections, 'routes/files.ts no longer lists the sections that show products')
      return quoted(sections[1], /'([a-z_]+)'/g).map((m) => `${m[1]}:view`)
    },
  },
  {
    file: 'routes/reports.ts',
    needle: "getActionTier(user, kind === 'expenses' ? 'fees' : kind, 'export')",
    reach: () => {
      const kinds = /for \(const kind of \[([^\]]*)\]\)/.exec(textOf('routes/reports.ts'))
      assert.ok(kinds, 'routes/reports.ts no longer loops over its report kinds')
      return [...kinds[1].matchAll(/'([a-z_]+)'/g)].map((m) => `${m[1] === 'expenses' ? 'fees' : m[1]}:export`)
    },
  },
]

const workerActions = new Map()
for (const [pair, files] of literalPairs) workerActions.set(pair, [...new Set(files)].map((file) => `${file} (literal)`))
const unregistered = []
const matchedSites = new Set()
for (const site of variableSites) {
  const entry = DYNAMIC_SITES.find((candidate) => candidate.file === site.file && site.text.includes(candidate.needle))
  if (!entry) { unregistered.push(`${site.file}: ${site.text}`); continue }
  matchedSites.add(entry)
}
for (const entry of DYNAMIC_SITES) {
  if (!matchedSites.has(entry)) continue
  for (const pair of entry.reach()) workerActions.set(pair, [...(workerActions.get(pair) || []), `${entry.file} (variable)`])
}

// ---------------------------------------------------------------------------
// Worker checks on top-level permission keys
// ---------------------------------------------------------------------------
// The helper file holds the key sets and fallbacks, and the invariants file the default seeds: neither is a check.
const NOT_EVIDENCE = new Set([HELPERS_FILE, 'lib/coreDataInvariants.ts'])

// Which argument of each helper carries the permission key (hasAnyPermission takes an array, denyUnless a list).
const KEY_ARGUMENTS = {
  hasPermission: (args) => args.slice(1, 2),
  getPermissionTier: (args) => args.slice(1, 2),
  isReviewRequired: (args) => args.slice(1, 2),
  hasAnyPermission: (args) => args.slice(1, 2),
  denyUnless: (args) => args.slice(1),
  requireReadKey: (args) => args.slice(0, 1),
  requireKey: (args) => args.slice(0, 1),
  requirePermission: (args) => args.slice(0, 1),
  getActionTier: (args) => args.slice(1, 2),
  isActionBlocked: (args) => args.slice(1, 2),
}

function topLevelArguments(text, open) {
  const args = []
  let depth = 0
  let start = open + 1
  let quote = ''
  for (let i = open; i < text.length && i < open + 600; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '`') {
      quote = ch
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
      if (depth === 0) { args.push(text.slice(start, i)); return args }
    } else if (ch === ',' && depth === 1) {
      args.push(text.slice(start, i))
      start = i + 1
    }
  }
  return args
}

// The helpers that take a permission key (the two action helpers take a section and an action, read above).
const KEY_HELPERS = Object.keys(KEY_ARGUMENTS).filter((name) => !HELPERS.includes(name))
const KEY_HELPER_ALIAS = new RegExp(`\\b(?:const|let|var)\\s+(\\w+)\\s*=\\s*(${KEY_HELPERS.join('|')})\\b(?!\\s*\\()`, 'g')
// The names a file calls the key helpers by: their own, an import alias, or a local alias.
function keyHelperNames(text) {
  const names = new Map(KEY_HELPERS.map((name) => [name, name]))
  for (const clause of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'[^']*'/g)) {
    for (const part of clause[1].split(',')) {
      const [original, alias] = part.trim().split(/\s+as\s+/)
      if (alias && KEY_HELPERS.includes(original.trim())) names.set(alias.trim(), original.trim())
    }
  }
  for (const declaration of text.matchAll(KEY_HELPER_ALIAS)) names.set(declaration[1], declaration[2])
  return names
}
const LITERAL_KEY = /^\s*(?:\[\s*(?:'[a-z_]+'\s*,?\s*)*\]|'[a-z_]+')\s*$/

const checkedKeys = new Map()
const variableKeySites = []
for (const [file, text] of workerText) {
  if (NOT_EVIDENCE.has(file)) continue
  const names = new Map([...Object.keys(KEY_ARGUMENTS).map((name) => [name, name]), ...calleeNames(text), ...keyHelperNames(text)])
  for (const match of text.matchAll(new RegExp(`\\b(${[...names.keys()].join('|')})\\s*\\(`, 'g'))) {
    const helper = names.get(match[1])
    const args = topLevelArguments(text, match.index + match[0].length - 1)
    for (const argument of KEY_ARGUMENTS[helper](args)) {
      const literals = LITERAL_KEY.test(argument) ? [...argument.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]) : []
      for (const key of literals) checkedKeys.set(key, [...(checkedKeys.get(key) || []), `${file} ${helper}`])
      if (!literals.length && !HELPERS.includes(helper)) variableKeySites.push(`${file}: ${helper}(${args.map((arg) => collapse(arg)).join(', ')})`)
    }
  }
}

// Any other reading of the key helpers (handed to another function, stored in an object) hides its keys.
const LOCAL_KEY_WRAPPERS = { 'routes/promotions.ts': ['requireKey', 'requireReadKey'] }
const bareKeyHelperUses = []
for (const [file, text] of workerText) {
  if (file === HELPERS_FILE) continue
  const names = keyHelperNames(text)
  const bare = text.replace(IMPORT_CLAUSE, '').replace(KEY_HELPER_ALIAS, '')
  for (const use of bare.matchAll(new RegExp(`\\b(${[...names.keys()].join('|')})\\b(?!\\s*\\()`, 'g'))) {
    if (/(?:const|let|var|function)\s+$/.test(bare.slice(Math.max(0, use.index - 12), use.index)) && (LOCAL_KEY_WRAPPERS[file] || []).includes(use[1])) continue
    bareKeyHelperUses.push(`${file}: ${collapse(bare.slice(Math.max(0, use.index - 40), use.index + 60))}`)
  }
}

// Permission maps read as a whole rather than asked a question: the keys read from them are invisible to the
// helper scan, so each file is listed with the keys it reads.
const DIRECT_READ_CALL = /\b(?:getMergedPermissions|parsePermissions)\s*\(/g
const directReadFiles = new Map()
for (const [file, text] of workerText) {
  if (file === HELPERS_FILE) continue
  const reads = [...text.replace(IMPORT_CLAUSE, '').matchAll(DIRECT_READ_CALL)].length
  if (reads) directReadFiles.set(file, reads)
}

function workerChecksKey(key) {
  const call = checkedKeys.get(key)
  if (call) return `${call[0].split(' ')[0]} (check call)`
  const inventoryAccess = workerText.get('lib/inventoryCheckAccess.ts') || ''
  const inventoryFields = inventoryAccess.match(/INVENTORY_CHECK_FIELDS\s*=\s*\[([^\]]+)\]/)
  if (inventoryFields && inventoryAccess.includes('permissions[`inventory_check_show_${field}`]')) {
    const keys = [...inventoryFields[1].matchAll(/'([a-z_]+)'/g)].map(match => `inventory_check_show_${match[1]}`)
    if (keys.includes(key)) return 'lib/inventoryCheckAccess.ts (enumerated field check)'
  }
  const directFile = Object.keys(DIRECT_READS).find((file) => DIRECT_READS[file].keys.includes(key))
  if (directFile) return `${directFile} (direct read)`
  const table = new RegExp(`(?:'${key}'|"${key}"|\\.${key}\\b|(?:^|[\\s,{(])${key}\\s*:)`)
  const tableFile = TABLE_FILES.find((file) => table.test(workerText.get(file) || ''))
  return tableFile ? `${tableFile} (table)` : null
}

// ---------------------------------------------------------------------------
// The role editor
// ---------------------------------------------------------------------------
const { PERMISSION_ACTIONS, outcomeAt, actionAllowed } = loadModule(path.join(ROOT, 'frontend', 'src', 'utils', 'permissionActions.ts'))
const { PERMISSION_SECTIONS } = loadModule(path.join(ROOT, 'frontend', 'src', 'components', 'users', 'permissionDefinitions.ts'))
const definitionByKey = new Map(PERMISSION_SECTIONS.flatMap((section) => section.permissions.map((permission) => [permission.key, permission])))
const allActions = new Map(Object.entries(PERMISSION_ACTIONS).flatMap(([key, actions]) => actions.map((action) => [`${key}:${action.key}`, action])))
// A followed control rides another row's switch and has no row of its own.
const editorAction = new Map([...allActions].filter(([, action]) => !action.follows))
const followedControl = new Map([...allActions].filter(([, action]) => action.follows))
const editorRows = new Set(editorAction.keys())

// ---------------------------------------------------------------------------
// Listed differences, each with the reason it is allowed
// ---------------------------------------------------------------------------
const ALWAYS_REFUSED = {
  'branches:add': 'Shop and Warehouse are fixed: the route checks the switch and then always answers 409, so there is nothing to grant.',
  'branches:delete': 'Shop and Warehouse are fixed: the route checks the switch and then always answers 409, so there is nothing to grant.',
}
const SECTION_LEVEL = {
  'pos:discount': 'POS is one switch, on or off. Whoever has it together with Review and seeing costs may approve a discount (owner, 28 Dec 2026: no new right), so there is no row of its own.',
  'audit_log:view': 'The section tier is the switch (None / View = own entries / Full = everyone), so a separate row would say the same thing twice.',
  'promotions:view': 'The section tier is the switch (None / View / Full), so a separate row would say the same thing twice.',
}
const BROWSER_ONLY = {
  dashboard_export: { gates: [['frontend/src/components/dashboard/Dashboard.tsx', /hasPermission\('dashboard_export'\)/]], why: 'The export file is built in the browser from data already loaded.' },
  'products:export': { gates: [['frontend/src/components/products/Products.tsx', /can\('products',\s*'export'\)/]], why: 'The export file is built from rows the page already loaded.' },
  'branches:export': { gates: [['frontend/src/components/branches/Branches.tsx', /can\('branches',\s*'export'\)/]], why: 'The export file is built from rows the page already loaded.' },
}
const PENDING_OWNER = {
}
const MASTER_KEY = { all: 'The administrator override, evaluated by isAdminControlUser in lib/permissions.ts.' }
// Keys the Worker checks that the editor has no key for.
const WORKER_ONLY_KEYS = {
  contacts_full_phone: 'Every signed-in staff session reads full numbers (owner, 12 Nov 2026); lib/phoneAccess.ts keeps the grant check as holdsFullPhoneGrant, the switch-back, so there is no editor row.',
}
// Rows that show Review as blocked although a gate on the same action only stops 'none': the route first
// refuses a Review caller outright, then honours the switch for a Full Access one.
const REFUSED_AT_PARTIAL = {
  'contacts:delete': { file: 'routes/contacts.ts', proof: [/Deleting a \$\{config\.entity\} requires Full Access to Contacts -- Review support for this action is not built/] },
  'contacts:merge': { file: 'routes/contacts.ts', proof: [/Merging \$\{config\.entity\}s requires Full Access to Contacts -- Review support for this action is not built/] },
  'contacts:bulk_delete': { file: 'routes/contacts.ts', proof: [/Bulk delete requires Full Access to Contacts -- Review support for this action is not built/] },
  'contacts:bulk': {
    file: 'routes/contacts.ts',
    proof: [/Merging \$\{config\.entity\}s requires Full Access to Contacts -- Review support/, /Bulk delete requires Full Access to Contacts -- Review support/],
  },
  'returns:edit': { file: 'routes/returns.ts', proof: [/Editing a return requires Full Access to Returns -- Review support for this action is not built yet/] },
}
// Page controls that ride an editor row's switch but are gated more tightly (a followed control in
// PERMISSION_ACTIONS), each proved against the route that refuses a weaker caller.
const FOLLOWED_CONTROLS = {
  'contacts:relink_sales': {
    file: 'routes/contacts.ts',
    proof: [
      /app\.post\('\/customers\/link-conflicts\/relink'[\s\S]{0,700}?denyUnlessFullContactAction\(c, 'resolve_conflicts'\)/,
      /app\.post\('\/customers\/link-conflicts\/resolve-missing'[\s\S]{0,700}?denyUnlessFullContactAction\(c, 'resolve_conflicts'\)/,
    ],
  },
  // A cost on a received line needs Edit product costs on every receiving route (an administrator always holds it); the stock session is the one proved here.
  'inventory:receive_costs': {
    file: 'lib/stockSession.ts',
    proof: [/function commitStockSession\([^)]*\) \{\s*if \(hasAcquisitionCostInput\(raw, user\)\)\s*fail\('Entering receipt costs needs Edit product costs\./],
  },
  'returns:supplier': {
    file: 'routes/returns.ts',
    proof: [/app\.post\('\/supplier'[\s\S]{0,400}?!canEditAcquisitionCosts\(user\)\)\s*return c\.json\(\{ error: 'Recording supplier return costs and settlement needs Edit product costs\./],
  },
  'inventory:rename_reasons': {
    file: 'routes/inventory.ts',
    proof: [/app\.post\('\/reasons\/replace'[\s\S]{0,700}?getActionTier\(user, 'inventory', 'edit_reasons'\) === 'none'[\s\S]{0,400}?getPermissionTier\(user, 'inventory'\) !== 'full'[\s\S]{0,300}?full_access_required/],
  },
  // A starting quantity on a new product is a stock-in: POST / and POST /variant refuse it through openingStockRefusal.
  'products:opening_stock': {
    file: 'routes/products.ts',
    proof: [
      /const openingStockRefusal = \(user, body\) =>\s*Number\(body\.stock_quantity\) > 0 \? foldStockInPermissionRefusal\(user\) : null/,
      /app\.post\('\/'[\s\S]{0,12000}?openingStockRefusal\(user, body\)/,
      /app\.post\('\/variant'[\s\S]{0,4000}?openingStockRefusal\(user, body\)/,
    ],
  },
  // A products import file that adds or changes stock is refused whole unless its author holds Adjust / receive at Full.
  'products:import_stock': {
    file: 'lib/importEngine.ts',
    proof: [
      /const allowProductStockWrites = !isStockAdjustImportType\(job\.type\) \|\| getActionTier\(actor, 'inventory', 'adjust'\) === 'full'/, /export function isStockAdjustImportType\(type\) \{\s*return type === 'products' \|\| type === 'inventory' \|\| type === 'stock_actions';?\s*\}/,
      /if \(!authority\.allowProductStockWrites\) \{[\s\S]{0,200}?importResultsChangeStock\(db, job\.type, results, job\.policy_json\)[\s\S]{0,200}?ImportApplyAuthorizationError\('inventory:adjust'/,
    ],
  },
  // 6.0.949 (P3-2): an inventory or stock-actions file that moves stock is refused the same way -- whole at approve
  // (routes/importJobs.ts, proved in the import-types check below), and at apply for the user who authorized it: a whole
  // inventory file, or each dispatched plan of a stock-actions file.
  'inventory:import_stock': {
    file: 'lib/importEngine.ts',
    proof: [
      /export function isStockAdjustImportType\(type\) \{\s*return type === 'products' \|\| type === 'inventory' \|\| type === 'stock_actions';?\s*\}/,
      /const allowProductStockWrites = !isStockAdjustImportType\(job\.type\) \|\| getActionTier\(actor, 'inventory', 'adjust'\) === 'full'/,
      /if \(!authority\.allowProductStockWrites\) \{[\s\S]{0,200}?importResultsChangeStock\(db, job\.type, results, job\.policy_json\)[\s\S]{0,200}?ImportApplyAuthorizationError\('inventory:adjust'/,
      /if \(stockWritesDenied && stockActionPlanChangesStock\(plan\)\) \{\s*throw new ImportApplyAuthorizationError\('inventory:adjust'/,
    ],
  },
}
// Second grants a row or followed control names (`requires`), each proved against the Worker code that demands it.
const SALE_LINK_GRANTS = [
  /app\.post\('\/customers\/link-conflicts\/relink'[\s\S]{0,900}?getActionTier\(user, 'sales', 'customer'\) !== 'full' \|\| getActionTier\(user, 'sales', 'customer_reassign'\) !== 'full'/,
  /app\.post\('\/customers\/link-conflicts\/resolve-missing'[\s\S]{0,900}?getActionTier\(user, 'sales', 'customer'\) !== 'full' \|\| getActionTier\(user, 'sales', 'customer_reassign'\) !== 'full'/,
]
// An entry is one { file, proof } or a list of them when the Worker demands the grant in more than one file.
const REQUIREMENT_PROOFS = {
  'contacts:bulk': [
    {
      file: 'routes/contacts.ts',
      proof: [
        /app\.post\(`\$\{config\.path\}\/merge`[\s\S]{0,1500}?getActionTier\(user, 'contacts', 'bulk'\) === 'none'/,
        /app\.post\(`\$\{config\.path\}\/bulk-delete-jobs`[\s\S]{0,1500}?getActionTier\(user, 'contacts', 'bulk'\) === 'none'/,
      ],
    },
    { file: 'routes/importJobs.ts', proof: [/overrideSection === 'contacts' && isActionBlocked\(user, 'contacts', 'bulk'\)/] },
    { file: 'lib/importEngine.ts', proof: [/section === 'contacts' && isActionBlocked\(actor, 'contacts', 'bulk'\)/] },
  ],
  'products:add': {
    file: 'routes/products.ts',
    proof: [/app\.post\('\/variant'[\s\S]{0,700}?getActionTier\(user, 'products', 'variant'\) !== 'full' \|\| getActionTier\(user, 'products', 'add'\) !== 'full'/],
  },
  // A bulk-delete job deletes what DELETE /:id deletes, so create and cancel both ask for Delete as well (PERM-UI review E1).
  'products:delete': {
    file: 'routes/products.ts',
    proof: [
      /function productBulkDeleteTier\(user\) \{\s*const tier = getActionTier\(user, 'products', 'bulk_delete'\);?\s*return getActionTier\(user, 'products', 'delete'\) === 'none' \? 'none' : tier;?\s*\}/,
      /app\.post\('\/bulk-delete-jobs', async[\s\S]{0,300}?const tier = productBulkDeleteTier\(user\)/,
      /app\.post\('\/bulk-delete-jobs\/:id\/cancel'[\s\S]{0,300}?productBulkDeleteTier\(user\) !== 'full'/,
    ],
  },
  'contacts:delete': {
    file: 'routes/contacts.ts',
    proof: [
      /app\.post\(`\$\{config\.path\}\/bulk-delete-jobs`[\s\S]{0,2000}?getActionTier\(user, 'contacts', 'delete'\) === 'none'/,
      /app\.post\(`\$\{config\.path\}\/bulk-delete-jobs\/:id\/cancel`[\s\S]{0,600}?getActionTier\(user, 'contacts', 'delete'\) !== 'full'/,
    ],
  },
  'inventory:adjust': [
    { file: 'lib/createFold.ts', proof: [/function foldStockInPermissionRefusal\(user\) \{\s*if \(user && getActionTier\(user, 'inventory', 'adjust'\) === 'full'\)\s*return canEditAcquisitionCosts\(user\) \? null :/] },
    { file: 'lib/importEngine.ts', proof: [/const allowProductStockWrites = !isStockAdjustImportType\(job\.type\) \|\| getActionTier\(actor, 'inventory', 'adjust'\) === 'full'/, /export function isStockAdjustImportType\(type\) \{\s*return type === 'products' \|\| type === 'inventory' \|\| type === 'stock_actions';?\s*\}/] },
  ],
  product_cost_edit: { file: 'routes/importJobs.ts', proof: [/: !canEditAcquisitionCosts\(user\) \? 'product_cost_edit_required' : !canViewAcquisitionCosts\(user\) \? 'product_cost_view_required' : null/, /if \(missing\)\s*return c\.json\(/] },
  product_cost_view: { file: 'routes/importJobs.ts', proof: [/const isRead = c\.req\.method === 'GET' \|\| c\.req\.method === 'HEAD'/, /const missing = isRead \? \(canViewAcquisitionCosts\(user\) \? null : 'product_cost_view_required'\)/, /: !canEditAcquisitionCosts\(user\) \? 'product_cost_edit_required' : !canViewAcquisitionCosts\(user\) \? 'product_cost_view_required' : null/] },
  destructive_delete: { file: 'lib/importEngine.ts', proof: [/!hasPermission\(user, 'destructive_delete'\)\)\s*return 'destructive_delete'/] },
  'products:import': { file: 'routes/importJobs.ts', proof: [/requireImportPermission\(c, undefined, type\)[\s\S]{0,300}?missingDestructiveImportPermission\(/, /isActionBlocked\(user, overrideSection, 'import'\)/] },
  'sales:customer': { file: 'routes/contacts.ts', proof: SALE_LINK_GRANTS },
  'sales:customer_reassign': { file: 'routes/contacts.ts', proof: SALE_LINK_GRANTS },
}
// Calls of a key helper whose key is a variable: the scan cannot read which keys they check, so each is listed with
// where the value comes from. `count` is how many identical calls the file makes.
const VARIABLE_KEY_SITES = [
  { file: 'lib/contactSalesSource.ts', call: 'getPermissionTier(user, SOURCE_GRANT[raw])', count: 1, why: 'SOURCE_GRANT in the same file maps a contact source to pos or sales.' },
  { file: 'lib/importEngine.ts', call: 'hasPermission(actor, permission)', count: 1, why: 'Each key of permissionsForImportType: products, inventory, sales or contacts.' },
  { file: 'lib/reviewGate.ts', call: 'getPermissionTier(user, section)', count: 1, why: 'The review-tier section the caller passes to maybeQueueForReview.' },
  { file: 'lib/undoAppliers.ts', call: 'getPermissionTier(user, applier.permission)', count: 1, why: 'The permission of an undo applier, a literal in the applier table (read as a dynamic site above).' },
  { file: 'routes/actionHistory.ts', call: 'hasPermission(user, permission)', count: 2, why: 'permissionForActionHistory (ENTITY_PERMISSION_MAP in lib/permissions.ts), or the transfer payload\'s branches / inventory.' },
  { file: 'routes/compat.ts', call: 'denyUnless(c, ...perms)', count: 1, why: 'The definition of the local denyUnless wrapper; its callers pass literals, which the scan reads.' },
  { file: 'routes/compat.ts', call: 'hasAnyPermission(user, perms)', count: 1, why: 'The same wrapper: perms are the literals its callers pass.' },
  { file: 'routes/importJobs.ts', call: 'hasPermission(user, permission)', count: 2, why: 'Each key of permissionsForType: products, inventory, sales or contacts.' },
  { file: 'routes/notifications.ts', call: 'hasPermission(user, importPermissionForType(row.type))', count: 1, why: 'The import type\'s section: products, inventory, sales or contacts.' },
  { file: 'routes/promotions.ts', call: 'hasPermission(c.get(\'user\'), key)', count: 1, why: 'The local requireKey / requireReadKey wrappers; their callers pass literals, which the scan reads.' },
  { file: 'routes/promotions.ts', call: 'hasPermission(user, key)', count: 1, why: 'The same wrappers.' },
  { file: 'routes/promotions.ts', call: 'getPermissionTier(c.get(\'user\'), key)', count: 1, why: 'The same wrappers.' },
  { file: 'routes/reviewQueue.ts', call: 'getPermissionTier(user, row.section)', count: 1, why: 'The section of the pending action being approved or rejected (a review-tier key).' },
  { file: 'routes/settings.ts', call: 'hasPermission(user, bucket)', count: 1, why: 'settingsBucketPermissionFor(key): drive_credentials, business_identity or sales_policy, which the table above reads.' },
]
// Files that read the merged permission map directly, with the keys they read as properties.
const DIRECT_READS = {
  'lib/inventoryCheckAccess.ts': { keys: [], why: 'Reads the merged map once; exact inventory_check_show_ fields are enumerated and checked by workerChecksKey, and the dedicated page key is checked through getActionTier.' },
  'lib/acquisitionCostAccess.ts': { keys: ['product_cost_view', 'product_cost_edit'], why: 'The two cost grants are separate keys read off the merged map.' },
  'lib/undoAppliers.ts': { keys: ['product_supplier_view'], why: 'Undo and redo of a supplier change ask canViewSupplier (lib/acquisitionCostAccess.ts), as the change itself does.' },
  'routes/products.ts': { keys: [], why: 'Hands the merged map to restrictToImageOnlyFields (lib/productWrites.ts), which reads the products_image_only keys.' },
}
// Branch reads that do not check branches:view.
const OPEN_READS = {
  'GET /': 'Every signed-in user: the branch pickers on every page list the branches, so the list is not gated. It carries the address fields; reported to the owner, not changed here.',
}
// Every Worker refusal that names a cost grant, and what it means for the editor. `row`: the grant is a `requires`
// on an import row. `input`: only a request that carries a cost field is refused, so a role without the grant just
// leaves the field out and no row is affected. `unmodelled`: refuses a whole control for a role without the grant and
// the editor does not say so yet (listed so it is a decision, not an oversight).
const COST_GATES = [
  { text: 'This import format needs View and Edit product costs', how: 'row' },
  { text: 'Reading financial import data needs View product costs', how: 'row' },
  { text: 'Entering receipt costs needs Edit product costs', how: 'control', why: 'Shown as the Receipt costs control after Adjust / receive (inventory:receive_costs), which needs Edit product costs (owner, 17 Nov 2026).' },
  { text: 'Changing receipt costs needs Edit product costs', how: 'input' },
  { text: 'Changing stored receipt costs needs Edit product costs', how: 'input' },
  { text: 'Reversing a cost change needs Edit product costs', how: 'input' },
  { text: 'Changing catalog costs needs Edit product costs', how: 'input' },
  { text: 'Setting catalog costs needs Edit product costs', how: 'input' },
  { text: 'Submitting return cost overrides needs Edit product costs', how: 'input' },
  { text: 'Submitting cost changes needs Edit product costs', how: 'input' },
  { text: 'Changing the cost needs Edit product costs', how: 'input' },
  { text: 'Confirming or reversing a $0 cost needs View product costs and Edit product costs', how: 'input' },
  { text: 'Recording supplier return costs and settlement needs Edit product costs', how: 'control', why: 'Shown as the Supplier returns control after Add (returns:supplier), which needs Edit and View product costs (owner, 17 Nov 2026).' },
  { text: 'Reviewing supplier return compensation and settlement needs View product costs', how: 'control', why: 'The same control: POST /returns/supplier.' },
  { text: 'Only an administrator can export an unredacted database backup', how: 'unmodelled', why: 'The Backup row has no action chips; its description says exporting and restoring need an administrator whatever the cost grants say (owner, 17 Nov 2026).' },
  { text: 'Only an administrator can restore a database backup', how: 'unmodelled', why: 'The same description covers restore.' },
  { text: 'Only an administrator can export database backups', how: 'unmodelled', why: 'Drive sync export: the same description.' },
  { text: 'Only an administrator can prepare a database restore', how: 'unmodelled', why: 'Staging a Drive restore: the same description.' },
]

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
check('every Worker action check is either a literal pair or a registered variable site', () => {
  assert.deepEqual(unregistered, [], `Register these in DYNAMIC_SITES with the pairs they can reach:\n${unregistered.join('\n')}`)
  const stale = DYNAMIC_SITES.filter((entry) => !matchedSites.has(entry)).map((entry) => `${entry.file}: ${entry.needle}`)
  assert.deepEqual(stale, [], `DYNAMIC_SITES entries that match no call site any more (remove them):\n${stale.join('\n')}`)
  assert.ok(workerActions.size > 55, `only ${workerActions.size} Worker actions found; the scan is broken`)
})

check('every use of the two action helpers is a direct call the scan can read', () => {
  assert.deepEqual(indirectUses, [], `getActionTier / isActionBlocked (or an alias of them) is used other than as a direct call, so its actions are invisible to this test:\n${indirectUses.join('\n')}`)
})

check('every call to an action wrapper passes literals', () => {
  const problems = []
  for (const [name, wrapper] of Object.entries(WRAPPERS)) {
    const text = textOf(wrapper.file)
    const calls = [...text.matchAll(new RegExp(`(?<!function\\s)\\b${name}\\s*\\(`, 'g'))].length
    const readable = [...text.matchAll(wrapper.literal)].length
    if (!calls) problems.push(`${name} is registered in WRAPPERS but ${wrapper.file} never calls it; remove it`)
    else if (calls !== readable) problems.push(`${wrapper.file}: ${calls - readable} of ${calls} calls to ${name} pass something other than literals, so the action they check is invisible`)
  }
  assert.deepEqual(problems, [])
})

check('every editor row belongs to a permission key the editor renders', () => {
  const orphans = Object.keys(PERMISSION_ACTIONS).filter((key) => !definitionByKey.has(key))
  assert.deepEqual(orphans, [], `PERMISSION_ACTIONS rows for keys the editor never lists (they would never render): ${orphans.join(', ')}`)
})

check('every second grant an undo applier names (alsoAction) is an action the role editor can switch off', () => {
  const pairs = alsoActionPairs(textOf('lib/undoAppliers.ts'))
  assert.ok(pairs.includes('products:supplier'), 'the scan sees the supplier.backfill second grant')
  const missing = pairs.filter((pair) => !editorRows.has(pair))
  assert.deepEqual(missing, [], `an applier demands a second grant the editor has no row for: ${missing.join(', ')}`)
})

check('control: an alsoAction the editor does not know is caught, a real one is not', () => {
  const pairs = alsoActionPairs("x = { permission: 'products', action: 'edit', alsoAction: 'no_such_action', run: async () => {} }")
  assert.deepEqual(pairs, ['products:no_such_action'])
  assert.equal(editorRows.has(pairs[0]), false, 'the invented grant has no editor row, so the check above would fail on it')
  assert.equal(editorRows.has('products:supplier'), true)
})

check('every Worker action has an editor row, or is listed with its reason', () => {
  const unexplained = [...workerActions.keys()].filter((pair) => !editorRows.has(pair) && !ALWAYS_REFUSED[pair] && !SECTION_LEVEL[pair]).sort()
  assert.deepEqual(unexplained, [], `Worker checks these actions but the editor cannot switch them off.\nAdd a row to PERMISSION_ACTIONS (frontend/src/utils/permissionActions.ts) or list a reason here:\n${unexplained.map((pair) => `${pair}  <- ${workerActions.get(pair).join(', ')}`).join('\n')}`)
})

check('every row shows the Review outcome the Worker gives its switch', () => {
  const problems = []
  for (const [pair, action] of editorAction) {
    const sites = (partialSites.get(pair) || []).filter((site) => site.passes !== null)
    const passes = sites.filter((site) => site.passes)
    const refuses = sites.filter((site) => !site.passes)
    const where = (list) => [...new Set(list.map((site) => site.file))].join(', ')
    if (action.controlReview) {
      if (!passes.length || !refuses.length) problems.push(`${pair}: the row separates its badge from its page tool, but the Worker has ${passes.length} lenient and ${refuses.length} Full-only gates`)
    } else if (action.review === 'block') {
      if (passes.length && !REFUSED_AT_PARTIAL[pair]) problems.push(`${pair}: the editor shows Review as blocked, but the Worker lets it through (only 'none' stops it) in ${where(passes)}`)
    } else if (sites.length && !passes.length) {
      problems.push(`${pair}: the editor shows ${action.review} at Review, but every Worker gate demands Full Access (${where(refuses)})`)
    }
  }
  assert.deepEqual(problems, [], `The role editor and the Worker disagree about Review.\nFix the row in PERMISSION_ACTIONS (frontend/src/utils/permissionActions.ts), or list a refusal in REFUSED_AT_PARTIAL:\n${problems.join('\n')}`)
})

check('a listed Review refusal is still true', () => {
  const problems = []
  for (const [pair, entry] of Object.entries(REFUSED_AT_PARTIAL)) {
    const action = editorAction.get(pair)
    if (!action || action.review !== 'block') problems.push(`${pair} is listed as refused at Review but the editor row is ${action ? action.review : 'gone'}`)
    if (!(partialSites.get(pair) || []).some((site) => site.passes === true)) problems.push(`${pair}: no Worker gate lets Review through any more; remove it from REFUSED_AT_PARTIAL`)
    for (const proof of entry.proof) if (!proof.test(textOf(entry.file))) problems.push(`${pair}: ${entry.file} no longer refuses a Review caller (${proof})`)
  }
  assert.deepEqual(problems, [])
})

// ---------------------------------------------------------------------------
// What a role that holds Settings Full is granted without holding the key itself: nothing (owner, 21 Oct 2026)
// ---------------------------------------------------------------------------
// The role editor says Full opens a module's main access, and shows any other grant as "Included in Full" (the
// catalog's `coveredBy`) exactly when the Worker answers true for it because Settings is Full. A fallback with no
// mark leaves the grid saying "off" for access the role really has; a mark with no fallback says "on" for access it
// lacks. This block reads every place the Worker tests the Settings grant and holds the two to one list.
//
// Scanned shapes (comment-free emit of every Worker file that names a permission helper):
//   - a key helper (hasPermission, getPermissionTier, hasAnyPermission, denyUnless, ...) asked about the literal 'settings'
//   - lib/permissions.ts hasPermission(): `normalized === 'x' && permissions.settings === true`
//   - a `const NAME_KEYS = [... 'settings' ...]` list
// A new site in any of those shapes fails until it is added to SETTINGS_FULL_SITES, which forces the question
// "does this give Settings Full something the grid shows as a separate switch?" at the moment it is written.
function settingsGrantSites(file, text) {
  const sites = []
  const names = new Map([...Object.keys(KEY_ARGUMENTS).map((name) => [name, name]), ...calleeNames(text), ...keyHelperNames(text)])
  for (const match of text.matchAll(new RegExp(`\\b(${[...names.keys()].join('|')})\\s*\\(`, 'g'))) {
    const helper = names.get(match[1])
    if (HELPERS.includes(helper)) continue
    const args = topLevelArguments(text, match.index + match[0].length - 1)
    const keys = KEY_ARGUMENTS[helper](args).flatMap((argument) => (LITERAL_KEY.test(argument) ? [...argument.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]) : []))
    if (keys.includes('settings')) sites.push(`${file}: ${helper}(${args.map((arg) => collapse(arg)).join(', ')})`)
  }
  for (const m of text.matchAll(/normalized === '([a-z_]+)' && permissions\.settings === true/g)) sites.push(`${file}: ${m[1]} falls back to permissions.settings`)
  for (const m of text.matchAll(/\bconst\s+([A-Z][A-Z_]*KEYS)\s*=\s*\[([^\]]*)\]/g)) {
    if (/'settings'/.test(m[2])) sites.push(`${file}: ${m[1]} = [${collapse(m[2])}]`)
  }
  return sites
}

// Each place the Worker tests the Settings grant, and what it gives a role that holds Settings Full:
//   covers  catalog keys it grants through Settings Full -> each must carry `coveredBy: 'settings'`, and no key may
//           carry the mark without being listed here
//   main    Settings' own access (it has no row of its own), in words; `says` is what the Settings description must
//           name so the grid does not understate it
const SETTINGS_FULL_SITES = [
  { site: "routes/runtime.ts: hasPermission(user, 'settings')", main: 'GET /runtime/catalog-integrity (no screen calls it)', says: 'system checks' },
  { site: "routes/settings.ts: hasPermission(user, 'settings')", count: 2, main: 'every non-bucket setting key (a bucket key needs its own grant) and the admin-only branch' },
  { site: "routes/settings.ts: getPermissionTier(user, 'settings')", main: 'payment-method reads: Settings View or Full' },
  { site: "lib/settingsVisibility.ts: getPermissionTier(user, 'settings')", main: 'Settings View or Full reads every setting' },
]

check('every place the Worker tests the Settings grant is listed, and none of them is a fallback that grants a separate switch', () => {
  const found = new Map()
  for (const [file, text] of workerText) for (const site of settingsGrantSites(file, text)) found.set(site, (found.get(site) || 0) + 1)
  const listed = new Map(SETTINGS_FULL_SITES.map((entry) => [entry.site, entry.count || 1]))
  const problems = []
  for (const [site, count] of found) {
    if (/falls back to permissions\.settings/.test(site)) problems.push(`${site}  <- a Settings fallback is gone for good: Full means main access only`)
    else if (!listed.has(site)) problems.push(`${site}  <- not in SETTINGS_FULL_SITES. If it grants a Settings Full role something the grid shows as a separate switch, that is the fallback the owner removed; if it is Settings' own access, list it under main.`)
    else if (listed.get(site) !== count) problems.push(`${site}  <- ${count} call(s), SETTINGS_FULL_SITES says ${listed.get(site)}`)
  }
  for (const site of listed.keys()) if (!found.has(site)) problems.push(`${site}  <- listed but no longer in the Worker; delete the entry`)
  assert.deepEqual(problems, [])
  for (const entry of SETTINGS_FULL_SITES) assert.equal(Object.hasOwn(entry, 'covers'), false, 'no site may cover a separate switch through Settings Full')
})

check('no catalog row is marked as covered by another module, and the strict hasPermission has no fallback', () => {
  assert.deepEqual([...definitionByKey.values()].filter((def) => def.coveredBy || def.defaultFromFull).map((def) => def.key), [], 'coveredBy / defaultFromFull are retired: Full = main access only')
  const permissionsText = textOf('lib/permissions.ts')
  assert.doesNotMatch(permissionsText, /permissions\.settings === true/, 'lib/permissions.ts hasPermission must not fall back to Settings')
  assert.match(permissionsText, /return permissions\[normalized\] === true/, 'hasPermission is the strict stored-true test')
})

check('every Settings bucket and strip key needs its own stored grant, read from the source', () => {
  const settingsText = textOf('routes/settings.ts')
  assert.match(settingsText, /!hasPermission\(user, bucket\)/, 'routes/settings.ts must demand the bucket key itself')
  assert.doesNotMatch(settingsText, /!hasPermission\(user, bucket\) && !hasPermission\(user, 'settings'\)/, 'a bucket key must not be saveable through Settings Full')
  const buckets = [...new Set(sectionsReturnedBy(settingsText, 'settingsBucketPermissionFor'))]
  assert.ok(buckets.length >= 7, `only ${buckets.length} settings buckets found; the scan is broken`)
  const strip = /const WEBSITE_EDITOR_STRIP_KEYS = \[([^\]]*)\]/.exec(textOf('routes/promotions.ts'))
  assert.ok(strip, 'routes/promotions.ts no longer lists WEBSITE_EDITOR_STRIP_KEYS')
  assert.deepEqual([...strip[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]), ['portal_posts', 'customer_portal'], 'the strip is writable by its own two grants only')
})

check('the Settings description says Identity, Policies, Receipts and Drive are separate switches, and claims no inclusion', () => {
  const settingsSection = PERMISSION_SECTIONS.find((section) => section.key === 'settings')
  const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'lang', 'en.json'), 'utf8'))
  const texts = { 'permissionDefinitions.ts description': settingsSection.description, 'en.json perm_section_settings_desc': pack[`${settingsSection.tKey}_desc`] }
  const problems = []
  for (const [where, text] of Object.entries(texts)) {
    assert.equal(typeof text, 'string', `${where} is missing`)
    if (!/separate switches/i.test(text)) problems.push(`${where} does not say the extras are separate switches`)
    if (/include/i.test(text.replace(/includes? no/i, ''))) problems.push(`${where} claims an inclusion: "${text}"`)
  }
  assert.deepEqual(problems, [])
})

check('control: the Settings scan reports each shape, and ignores a Settings word that is not a permission check', () => {
  const sites = settingsGrantSites('routes/new.ts', [
    "if (!hasPermission(user, 'settings')) return deny()",
    "const denied = denyUnless(c, 'backup', 'settings')",
    "if (normalized === 'ai_providers' && permissions.settings === true) return true",
    "const STRIP_KEYS = ['portal_posts', 'settings']",
    "await bumpVersion(c.env, 'settings')",
    "const NAMESPACES = ['products', 'settings']",
    "if (!hasPermission(user, 'sales_policy')) return deny()",
  ].join('\n'))
  assert.deepEqual(sites.sort(), [
    "routes/new.ts: STRIP_KEYS = ['portal_posts', 'settings']",
    'routes/new.ts: ai_providers falls back to permissions.settings',
    "routes/new.ts: denyUnless(c, 'backup', 'settings')",
    "routes/new.ts: hasPermission(user, 'settings')",
  ].sort())
})

check('every editor action row has a Worker check, or is listed as browser-only', () => {
  const unexplained = [...editorRows].filter((pair) => !workerActions.has(pair) && !BROWSER_ONLY[pair]).sort()
  assert.deepEqual(unexplained, [], `The editor offers these rows but no Worker route checks them (a fake control):\n${unexplained.join('\n')}`)
})

check('every top-level editor key has a Worker check, or is listed', () => {
  const unexplained = []
  for (const key of definitionByKey.keys()) {
    if (workerChecksKey(key) || BROWSER_ONLY[key] || PENDING_OWNER[key] || MASTER_KEY[key]) continue
    unexplained.push(key)
  }
  assert.deepEqual(unexplained, [], `The editor lists these keys but no Worker code checks them:\n${unexplained.join('\n')}`)
})

check('every permission key the Worker checks has an editor key, or is listed', () => {
  const sections = new Set([...workerActions.keys()].map((pair) => pair.split(':')[0]))
  const keys = new Set([...checkedKeys.keys(), ...sections])
  const unexplained = [...keys].filter((key) => !definitionByKey.has(key) && !WORKER_ONLY_KEYS[key]).sort()
  assert.deepEqual(unexplained, [], `The Worker checks these permission keys but the editor has no key an administrator could switch off.\nAdd the key to PERMISSION_SECTIONS (frontend/src/components/users/permissionDefinitions.ts) or list it in WORKER_ONLY_KEYS with its reason:\n${unexplained.map((key) => `${key}  <- ${(checkedKeys.get(key) || ['an action check']).join(', ')}`).join('\n')}`)
  const stale = Object.keys(WORKER_ONLY_KEYS).filter((key) => definitionByKey.has(key) || !keys.has(key))
  assert.deepEqual(stale, [], `WORKER_ONLY_KEYS entries the editor now has or the Worker no longer checks (remove them):\n${stale.join('\n')}`)
})

check('a listed exception is still true (no stale listing)', () => {
  const problems = []
  for (const pair of Object.keys(ALWAYS_REFUSED)) {
    if (!workerActions.has(pair)) problems.push(`${pair} is listed as always refused but the Worker no longer checks it`)
    if (editorRows.has(pair)) problems.push(`${pair} has an editor row although the Worker always refuses it: the switch would do nothing`)
  }
  for (const pair of Object.keys(SECTION_LEVEL)) {
    const [section] = pair.split(':')
    if (!workerActions.has(pair)) problems.push(`${pair} is listed as section-level but the Worker no longer checks it`)
    if (editorRows.has(pair)) problems.push(`${pair} now has an editor row; remove it from SECTION_LEVEL`)
    if (!definitionByKey.has(section)) problems.push(`${pair} is section-level but ${section} is not an editor key`)
  }
  for (const [name, entry] of Object.entries(BROWSER_ONLY)) {
    const isAction = name.includes(':')
    if (isAction ? workerActions.has(name) : workerChecksKey(name)) problems.push(`${name} is listed as browser-only but the Worker now checks it; remove it from BROWSER_ONLY`)
    if (isAction ? !editorRows.has(name) : !definitionByKey.has(name)) problems.push(`${name} is listed as browser-only but the editor has no such row`)
    for (const [file, pattern] of entry.gates) {
      const gateFile = path.join(ROOT, file)
      if (!fs.existsSync(gateFile) || !pattern.test(emit(gateFile))) problems.push(`${name} is listed as browser-only but ${file} no longer gates on it`)
    }
  }
  for (const key of Object.keys(PENDING_OWNER)) {
    if (!definitionByKey.has(key)) problems.push(`${key} is listed as pending Q6 but the editor no longer has the row; remove it from PENDING_OWNER`)
    const hit = workerChecksKey(key)
    if (hit) problems.push(`${key} is listed as pending Q6 but ${hit} now checks it; remove it from PENDING_OWNER`)
  }
  assert.deepEqual(problems, [])
})

check('always-refused branch actions really are refused after the switch check', () => {
  const text = textOf('routes/branches.ts')
  const handlers = [["app.post('/'", "app.put('/:id'", 'add'], ["app.delete('/:id'", 'export default app', 'delete']]
  for (const [startMarker, endMarker, action] of handlers) {
    const start = text.indexOf(startMarker)
    const end = text.indexOf(endMarker, start)
    assert.ok(start >= 0 && end > start, `routes/branches.ts handler ${startMarker} not found`)
    const body = text.slice(start, end)
    assert.match(body, new RegExp(`getActionTier\\(user, 'branches', '${action}'\\)`), `${action} handler no longer checks its switch`)
    assert.match(body, /CANONICAL_BRANCH_IDENTITY_CODE\s*\}\s*,\s*409/, `${action} handler no longer ends in the canonical 409 refusal`)
  }
})

const costImportTypes = () => {
  const found = /function isAcquisitionCostImport\([^)]*\) \{\s*return \[([^\]]*)\]\.includes/.exec(textOf('lib/acquisitionCostAccess.ts'))
  assert.ok(found, 'lib/acquisitionCostAccess.ts no longer lists the cost import types in isAcquisitionCostImport')
  return [...found[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
}
const importSectionFor = (type) => {
  const text = textOf('routes/importJobs.ts')
  const start = text.indexOf('function importActionSection(')
  assert.ok(start >= 0, 'routes/importJobs.ts no longer defines importActionSection')
  const body = text.slice(start, text.indexOf('\n}', start))
  const rule = [...body.matchAll(/if \(([^\n]*)\)\s*return '([a-z_]+)'/g)].find((entry) => entry[1].includes(`'${type}'`))
  return rule ? rule[2] : [...body.matchAll(/return '([a-z_]+)'/g)].pop()[1]
}

check('every second grant a row names is one the Worker demands', () => {
  const problems = []
  const used = new Set()
  for (const [pair, action] of allActions) {
    for (const requirement of action.requires ?? []) {
      used.add(requirement.key)
      const entry = REQUIREMENT_PROOFS[requirement.key]
      if (!entry) { problems.push(`${pair} requires ${requirement.key} but REQUIREMENT_PROOFS has no Worker proof for it`); continue }
      for (const part of [entry].flat()) {
        for (const proof of part.proof) if (!proof.test(textOf(part.file))) problems.push(`${pair} requires ${requirement.key} but ${part.file} no longer demands it (${proof})`)
      }
    }
  }
  for (const key of Object.keys(REQUIREMENT_PROOFS)) if (!used.has(key)) problems.push(`${key} is in REQUIREMENT_PROOFS but no editor row requires it any more; remove it`)
  assert.deepEqual(problems, [], 'The role editor and the Worker disagree about a second grant.\nFix the `requires` on the row in PERMISSION_ACTIONS (frontend/src/utils/permissionActions.ts), or update REQUIREMENT_PROOFS:')
})

check('every import type the Worker treats as a cost import has an import row that names both cost grants', () => {
  const problems = []
  const types = costImportTypes()
  assert.ok(types.length >= 3, `only ${types.length} cost import types found; the scan is broken`)
  const sections = new Set()
  for (const type of types) {
    const section = importSectionFor(type)
    sections.add(section)
    const keys = (allActions.get(`${section}:import`)?.requires ?? []).map((requirement) => requirement.key)
    for (const grant of ['product_cost_edit', 'product_cost_view']) {
      if (!keys.includes(grant)) problems.push(`import type '${type}' is a cost import in the Worker, but the ${section}:import row does not require ${grant}`)
    }
  }
  for (const [pair, action] of allActions) {
    if (pair.endsWith(':import') && (action.requires ?? []).some((requirement) => requirement.key === 'product_cost_edit') && !sections.has(pair.split(':')[0])) {
      problems.push(`${pair} requires the cost grants but the Worker does not treat ${pair.split(':')[0]} imports as cost imports`)
    }
  }
  assert.deepEqual(problems, [])
})

// The import types the Worker refuses, whole, to a user without Adjust / receive at Full when the file would move stock
// (lib/importEngine.ts isStockAdjustImportType). Read from the source so a type added there is a type this test asks the
// editor about.
const stockAdjustImportTypes = () => {
  const found = /export function isStockAdjustImportType\(type\) \{\s*return ((?:type === '[a-z_]+'(?: \|\| )?)+);?\s*\}/.exec(textOf('lib/importEngine.ts'))
  assert.ok(found, 'lib/importEngine.ts no longer defines isStockAdjustImportType as a list of `type === \'x\'` tests')
  return [...found[1].matchAll(/type === '([a-z_]+)'/g)].map((m) => m[1])
}
// The rows that can say "this import also needs inventory:adjust" for a section: its Import row, and a control riding it.
const importRowsOf = (section) => [`${section}:import`, ...[...followedControl].filter(([pair, action]) => pair.startsWith(`${section}:`) && action.follows === 'import').map(([pair]) => pair)]
const namesInventoryAdjust = (pair) => [...(allActions.get(pair)?.requires ?? [])].some((requirement) => requirement.key === 'inventory:adjust')

check('every import type the Worker refuses without Adjust / receive has an import row, or a control riding it, that names inventory:adjust', () => {
  const problems = []
  const types = stockAdjustImportTypes()
  assert.ok(types.length >= 3, `only ${types.length} stock-adjust import types found; the scan is broken`)
  const sections = new Set()
  for (const type of types) {
    const section = importSectionFor(type)
    sections.add(section)
    if (!importRowsOf(section).some(namesInventoryAdjust)) {
      problems.push(`import type '${type}' is refused by the Worker without inventory:adjust at Full, but neither ${section}:import nor a control riding it requires inventory:adjust, so the editor shows the import as available to a role every stock file is refused for`)
    }
  }
  for (const [pair, action] of allActions) {
    if (!namesInventoryAdjust(pair) || !(pair.endsWith(':import') || action.follows === 'import')) continue
    if (!sections.has(pair.split(':')[0])) problems.push(`${pair} requires inventory:adjust but the Worker does not gate ${pair.split(':')[0]} imports on it (isStockAdjustImportType)`)
  }
  assert.deepEqual(problems, [], 'The role editor and the Worker disagree about what an import needs.\nAdd a `requires: [INVENTORY_ADJUST]` control that follows the section\'s Import row in PERMISSION_ACTIONS (frontend/src/utils/permissionActions.ts):')
})

check('the approve and retry gates of a stock-moving import are the ones the editor claims', () => {
  const text = textOf('routes/importJobs.ts')
  assert.match(text, /async function requireChangedProductImportStockAction\(c, job\) \{\s*if \(!isStockAdjustImportType\(String\(job\.type \|\| ''\)\) \|\| getActionTier\(c\.get\('user'\), 'inventory', 'adjust'\) === 'full'\)\s*return null;/, 'the approve gate no longer asks inventory:adjust at Full for the stock-adjust import types')
  assert.match(text, /return c\.json\(\{ success: false, \.\.\.PRODUCT_IMPORT_STOCK_REFUSAL \}, 403\)/, 'the approve gate no longer refuses with PRODUCT_IMPORT_STOCK_REFUSAL')
  assert.equal([...text.matchAll(/const stockDenied = await requireChangedProductImportStockAction\(c, job\);\s*if \(stockDenied\)\s*return stockDenied;/g)].length, 2, 'the gate must run at approve and at retry-as-apply')
})

check('the import-type scan reads the three stock types and their sections, and only the stock sections name Adjust', () => {
  // A stock-adjust type the editor has no row for is caught by the check above; here the scan itself is exercised on its inputs.
  assert.deepEqual(stockAdjustImportTypes().sort(), ['inventory', 'products', 'stock_actions'])
  assert.deepEqual(['products', 'inventory', 'stock_actions'].map(importSectionFor), ['products', 'inventory', 'inventory'])
  assert.equal(importSectionFor('sales'), 'sales')
  assert.equal(importRowsOf('sales').some(namesInventoryAdjust), false, 'a section the Worker does not gate on Adjust names nothing, so adding sales to isStockAdjustImportType would fail the check above')
  assert.equal(importRowsOf('inventory').some(namesInventoryAdjust), true)
  assert.equal(importRowsOf('products').some(namesInventoryAdjust), true)
})

check('every followed control rides a row the Worker checks, is stricter than it, and is proved against its route', () => {
  const problems = []
  for (const [pair, action] of followedControl) {
    const parent = `${pair.split(':')[0]}:${action.follows}`
    if (!editorRows.has(parent)) problems.push(`${pair} follows ${parent}, which is not an editor row`)
    else if (!workerActions.has(parent)) problems.push(`${pair} follows ${parent}, which the Worker never checks`)
    if (action.review !== 'block') problems.push(`${pair}: a followed control is the Full Access part of its row, so review must be 'block'`)
    const entry = FOLLOWED_CONTROLS[pair]
    if (!entry) { problems.push(`${pair} is a followed control but FOLLOWED_CONTROLS has no Worker proof for it`); continue }
    for (const proof of entry.proof) if (!proof.test(textOf(entry.file))) problems.push(`${pair}: ${entry.file} no longer refuses a weaker caller (${proof})`)
  }
  for (const pair of Object.keys(FOLLOWED_CONTROLS)) if (!followedControl.has(pair)) problems.push(`${pair} is in FOLLOWED_CONTROLS but the editor table has no such followed control; remove it`)
  assert.deepEqual(problems, [])
})

check('every Worker refusal that names a cost grant is classified', () => {
  const seen = new Map()
  for (const file of workerFiles) {
    if (!/Only an administrator can|product costs/.test(fs.readFileSync(file, 'utf8'))) continue
    const text = workerText.get(rel(file)) ?? emit(file)
    // A refusal names either the administrator (backup and restore: never the cost grants) or the switch the role editor labels, "View product costs" / "Edit product costs".
    for (const match of text.matchAll(/'(Only an administrator can (?=[^']*(?:cost|import data|import format|backup|restore|settlement|compensation))[^']*)'/g)) {
      seen.set(match[1], [...(seen.get(match[1]) || []), rel(file)])
    }
    for (const match of text.matchAll(/'([A-Z][^'\n]*? needs (?:View and Edit|View|Edit) product costs[^'\n]*)'/g)) {
      seen.set(match[1], [...(seen.get(match[1]) || []), rel(file)])
    }
  }
  const known = (message) => COST_GATES.some((gate) => message.startsWith(gate.text))
  const unclassified = [...seen.keys()].filter((message) => !known(message))
  assert.deepEqual(unclassified, [], `A Worker route refuses a role for lacking a cost grant and COST_GATES does not say what that means for the editor (a \`requires\` on a row, an input-only refusal, or a listed gap):\n${unclassified.map((message) => `${message}  <- ${[...new Set(seen.get(message))].join(', ')}`).join('\n')}`)
  const stale = COST_GATES.filter((gate) => ![...seen.keys()].some((message) => message.startsWith(gate.text))).map((gate) => gate.text)
  assert.deepEqual(stale, [], `COST_GATES entries no Worker route refuses with any more (remove them):\n${stale.join('\n')}`)
})

check('every permission-key check passes a literal key or is a listed variable site', () => {
  const found = new Map()
  for (const site of variableKeySites) found.set(site, (found.get(site) || 0) + 1)
  const listed = new Map(VARIABLE_KEY_SITES.map((entry) => [`${entry.file}: ${entry.call}`, entry.count]))
  const problems = []
  for (const [site, count] of found) {
    if (!listed.has(site)) problems.push(`${site}  <- not listed in VARIABLE_KEY_SITES, so the key it checks is invisible to this test`)
    else if (listed.get(site) !== count) problems.push(`${site}  <- ${count} call(s), VARIABLE_KEY_SITES says ${listed.get(site)}`)
  }
  for (const [site] of listed) if (!found.has(site)) problems.push(`${site}  <- listed in VARIABLE_KEY_SITES but no longer in the Worker; remove it`)
  assert.deepEqual(problems, [], 'Add the call to VARIABLE_KEY_SITES with where its key comes from, or pass a literal key:')
})

check('no permission-key helper is passed around as a value', () => {
  assert.deepEqual(bareKeyHelperUses, [], `A key helper (or an alias of it) is used other than as a direct call, so the keys it checks are invisible to this test:\n${bareKeyHelperUses.join('\n')}`)
  const stale = Object.entries(LOCAL_KEY_WRAPPERS).flatMap(([file, names]) => names.filter((name) => !new RegExp(`\\b(?:const|let|var|function)\\s+${name}\\b`).test(textOf(file)))).map((name) => name)
  assert.deepEqual(stale, [], `LOCAL_KEY_WRAPPERS names a wrapper its file no longer declares: ${stale.join(', ')}`)
})

check('every read of the merged permission map is listed with the keys it reads', () => {
  const problems = []
  for (const [file, reads] of directReadFiles) {
    const entry = DIRECT_READS[file]
    if (!entry) { problems.push(`${file}: ${reads} direct read(s) of the merged permission map, not listed in DIRECT_READS`); continue }
    for (const key of entry.keys) if (!new RegExp(`\\.${key}\\b`).test(textOf(file))) problems.push(`${file}: listed as reading ${key} but no longer reads it`)
  }
  for (const file of Object.keys(DIRECT_READS)) if (!directReadFiles.has(file)) problems.push(`${file} is listed in DIRECT_READS but no longer reads the merged map; remove it`)
  assert.deepEqual(problems, [])
})

check('every branch read checks branches:view, or is a listed open read', () => {
  const text = textOf('routes/branches.ts')
  const starts = [...text.matchAll(/\bapp\.(get|post|put|patch|delete)\('([^']*)'/g)]
  const problems = []
  const reads = []
  starts.forEach((start, index) => {
    if (start[1] !== 'get') return
    const route = `GET ${start[2]}`
    reads.push(route)
    const body = text.slice(start.index, index + 1 < starts.length ? starts[index + 1].index : text.length)
    const checksView = /getActionTier\([^;]*?'branches', 'view'\)/.test(body)
    if (!checksView && !OPEN_READS[route]) problems.push(`${route} does not check branches:view and is not listed in OPEN_READS`)
    if (checksView && OPEN_READS[route]) problems.push(`${route} checks branches:view now; remove it from OPEN_READS`)
  })
  for (const route of Object.keys(OPEN_READS)) if (!reads.includes(route)) problems.push(`${route} is listed in OPEN_READS but routes/branches.ts has no such read`)
  assert.ok(reads.length >= 4, `only ${reads.length} branch reads found; the scan is broken`)
  assert.deepEqual(problems, [])
})

check('control: the scan sees known checks and misses a known gap', () => {
  assert.ok(workerActions.has('pos:manage_address_presets'), 'literal pair in routes/pos.ts')
  assert.ok(workerActions.has('contacts:resolve_conflicts'), 'variable site: denyUnlessFullContactAction')
  assert.ok(workerActions.has('fees:export'), 'variable site: reports kinds')
  assert.ok(workerActions.has('products:import_replace_all') && workerActions.has('sales:import'), 'import sections')
  assert.ok(!workerActions.has('products:export'), 'products:export is browser-only, never checked by the Worker')
  assert.ok(workerChecksKey('backup_restore') && workerChecksKey('contacts_suppliers') && workerChecksKey('product_cost_view'), 'check calls and table lookups')
  assert.ok(workerChecksKey('drive_credentials') && workerChecksKey('ai_providers'), 'drive_credentials and ai_providers are checked by the Worker')
  assert.equal(workerChecksKey('security_settings'), null, 'security_settings has no Worker check (its row is hidden)')
})

if (SHOW_TABLE) {
  const verdict = (pair) => {
    const inEditor = editorRows.has(pair)
    const inWorker = workerActions.has(pair)
    if (inEditor && inWorker) return 'matched'
    if (inWorker) return ALWAYS_REFUSED[pair] ? 'worker only: always refused' : SECTION_LEVEL[pair] ? 'worker only: section-level' : 'UNEXPLAINED worker only'
    return BROWSER_ONLY[pair] ? 'editor only: browser-only' : 'UNEXPLAINED editor only'
  }
  const pairs = [...new Set([...workerActions.keys(), ...editorRows])].sort()
  console.log('\nsection:action'.padEnd(44) + 'editor  worker  verdict')
  for (const pair of pairs) console.log(pair.padEnd(43) + (editorRows.has(pair) ? 'yes' : '-').padEnd(8) + (workerActions.has(pair) ? 'yes' : '-').padEnd(8) + verdict(pair))
  console.log('\ntop-level key'.padEnd(44) + 'worker check / listing')
  for (const key of definitionByKey.keys()) {
    const listing = BROWSER_ONLY[key] ? 'browser-only' : PENDING_OWNER[key] ? 'pending owner Q6' : MASTER_KEY[key] ? 'master key' : workerChecksKey(key) || 'UNEXPLAINED'
    console.log(key.padEnd(43) + listing)
  }
  console.log('\nsection:action'.padEnd(44) + 'off    middle   (page tool)  full   Worker gates at the middle tier')
  for (const [pair, action] of editorAction) {
    const definition = definitionByKey.get(pair.split(':')[0])
    const middle = !definition?.tier ? '-' : definition.middleTier === 'view' ? 'view' : 'review'
    const outcome = (tier) => (tier === '-' ? '-' : outcomeAt(action, tier))
    const tool = middle === '-' ? '-' : actionAllowed(pair.split(':')[0], action.key, middle) ? 'usable' : 'blocked'
    const sites = (partialSites.get(pair) || []).filter((site) => site.passes !== null)
    const gates = sites.length ? `${sites.filter((site) => site.passes).length} let it through / ${sites.filter((site) => !site.passes).length} Full only` : 'no literal gate'
    console.log(pair.padEnd(43) + outcome('none').padEnd(7) + outcome(middle).padEnd(9) + tool.padEnd(13) + outcome('full').padEnd(7) + gates)
  }
  console.log('\nrow or control'.padEnd(44) + 'second grants the Worker also demands')
  for (const [pair, action] of allActions) {
    if (action.requires?.length) console.log(pair.padEnd(43) + (action.follows ? `(rides ${action.follows}) ` : '') + action.requires.map((requirement) => requirement.key).join(', '))
  }
  console.log('\ncost grant refusals the editor does not state'.padEnd(44) + 'why')
  for (const gate of COST_GATES.filter((entry) => entry.how === 'unmodelled')) console.log(gate.text.slice(0, 42).padEnd(43) + gate.why)
}

// Count tasks (owner, 18 Nov 2026): the two grants are declared on both sides, named here so a rename or a dropped row fails this test and not only the generic scans above.
check('count tasks: inventory_check_issue is an editor extra of the sessions row and inventory_checks:tasks an editor action, and the Worker checks both', () => {
  const issue = definitionByKey.get('inventory_check_issue')
  assert.ok(issue, 'the editor has an inventory_check_issue key')
  assert.equal(issue.extraOf, 'inventory_checks', 'it is an extra of the Inventory check sessions row, off unless granted')
  assert.ok(issue.tKey && issue.shortTKey && issue.hintTKey, 'it carries translated label, short label and hint')
  assert.ok(workerChecksKey('inventory_check_issue'), 'the Worker checks inventory_check_issue')
  const tasks = editorAction.get('inventory_checks:tasks')
  assert.ok(tasks, 'the editor has an inventory_checks:tasks action row')
  assert.ok(tasks.tKey && tasks.shortTKey, 'the action carries translated labels')
  assert.ok(workerActions.has('inventory_checks:tasks'), 'the Worker checks inventory_checks:tasks')
  assert.equal(workerActions.has('inventory_checks:tasks'), editorRows.has('inventory_checks:tasks'), 'the Worker and the editor agree on the action')
})

const counts = { matched: 0, workerOnly: 0, editorOnly: 0 }
for (const pair of new Set([...workerActions.keys(), ...editorRows])) {
  if (editorRows.has(pair) && workerActions.has(pair)) counts.matched += 1
  else if (workerActions.has(pair)) counts.workerOnly += 1
  else counts.editorOnly += 1
}
console.log(`\n${workerActions.size} Worker actions, ${editorRows.size} editor rows: ${counts.matched} matched, ${counts.workerOnly} Worker-only (listed), ${counts.editorOnly} editor-only (listed); ${followedControl.size} followed controls, ${[...allActions.values()].filter((action) => action.requires?.length).length} rows or controls with second grants`)
if (failed) {
  console.log(`\n${failed} check(s) FAILED`)
  process.exitCode = 1
} else {
  console.log('permission catalog parity passed')
}
