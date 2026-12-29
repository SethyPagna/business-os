// Guards the 25 Sep 2026 location fix: the broadcast hub Durable Object is
// pinned to APAC (next to D1 and the Worker's placement), and no response
// waits on a hub round trip -- neither in a route handler nor in a lib
// function a route awaits.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const src = path.join(__dirname, '..', 'src')
const hub = fs.readFileSync(path.join(src, 'durable-objects', 'broadcastHub.ts'), 'utf8')
const index = fs.readFileSync(path.join(src, 'index.ts'), 'utf8')

assert.match(hub, /get\(env\.BROADCAST_HUB\.idFromName\(HUB_NAME\), \{ locationHint: 'apac' \}\)/, 'hub stub carries the APAC location hint')
assert.match(hub, /const HUB_NAME = 'global-apac'/, 'a fresh hub name, because a hint cannot move an existing instance')
assert.match(index, /broadcastHubStub\(c\.env\)\.fetch\(new Request\(`https:.*c\.req\.raw\)\)/, 'sockets connect to the APAC hub')
assert.doesNotMatch(index, /BROADCAST_HUB\.idFromName\('global'\)/, 'no socket attaches to the legacy hub')
assert.doesNotMatch(hub, /idFromName\('global'\)|LEGACY_HUB_NAME/, 'broadcast() no longer posts to the legacy hub')
assert.equal((hub.match(/idFromName\(/g) || []).length, 1, 'one hub instance is addressed per broadcast')

function tsFiles(dir) {
  return fs.readdirSync(dir).filter((file) => file.endsWith('.ts')).sort()
    .map((file) => ({ file, lines: fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/) }))
}

// The top-level declaration a line belongs to: the last column-0 line above
// it that opens a function, a const, a registerApplier(...) or an app route.
function unitOf(lines, index) {
  for (let i = index; i >= 0; i--) {
    const line = lines[i]
    if (!/^[A-Za-z]/.test(line)) continue
    const fn = /^(?:export )?(?:async )?function (\w+)/.exec(line)
    if (fn) return fn[1]
    const constant = /^(?:export )?const (\w+)/.exec(line)
    if (constant) return constant[1]
    const applier = /^registerApplier\(([^)]*?), async/.exec(line)
    if (applier) return `registerApplier(${applier[1]})`
    if (/^(?:import|export \{|type |interface |export (?:type|interface) )/.test(line)) continue
    return line.slice(0, 60)
  }
  return '<top>'
}

function unitText(lines, name) {
  const start = lines.findIndex((line, i) => /^[A-Za-z]/.test(line) && unitOf(lines, i) === name)
  if (start < 0) return null
  let end = start + 1
  while (end < lines.length && !(/^[A-Za-z]/.test(lines[end]) && unitOf(lines, end) !== name)) end++
  return lines.slice(start, end).join('\n')
}

const CALL = /\bbroadcast\((?:c\.env|ctx\.env|env)\b/
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line)

// ---- Routes: nothing awaits a broadcast directly. -------------------------
// Named, not fixed here: products.ts is owned by another lane
// (26 Sep 2026). A stale entry is reported, not failed, so that
// lane's fix does not turn this test red. (The create-fold's blocking broadcast
// that lived here moved to lib/createFold.ts with the helper, 13 Oct 2026; it is
// the PENDING entry below.)
const ROUTE_PENDING = {}
const routes = tsFiles(path.join(src, 'routes'))
const blocking = []
const routeSeen = new Set()
for (const { file, lines } of routes) {
  lines.forEach((line, i) => {
    if (isComment(line) || !/await broadcast\(/.test(line)) return
    const unit = unitOf(lines, i)
    if ((ROUTE_PENDING[file] || []).includes(unit)) { routeSeen.add(`${file}:${unit}`); return }
    blocking.push(`routes/${file}:${i + 1} (${unit})`)
  })
}
assert.deepEqual(blocking, [], `route handlers must use c.executionCtx.waitUntil(broadcast(...)): ${blocking.join(', ')}`)
for (const [file, units] of Object.entries(ROUTE_PENDING)) for (const unit of units) {
  if (!routeSeen.has(`${file}:${unit}`)) console.log(`note: ROUTE_PENDING ${file}:${unit} no longer awaits a broadcast -- drop the entry`)
}

// ---- Lib: every function that broadcasts is classified. -------------------
// QUEUE_ONLY: reached only from queue.ts's consumer (or its no-binding inline
//   fallback in lib/queueDispatch.ts, which runs the whole job in the caller
//   anyway). No request context exists; awaiting is correct.
// NOTIFIERS: the whole function is the deferred work; every route caller hands
//   it to c.executionCtx.waitUntil. W3 Slice A split each notify<X> into bump<X> (awaited before the
//   response, test-bump-before-response-pure.cjs) and announce<X> (the broadcasts, listed here).
// THREADED: takes an optional waitUntil from the route and awaits only when
//   none is given (tests, non-request callers).
// HANDLERS: a request handler split out of a route into lib/ (it takes the Hono context `c`; routes/ holds mounted routers only). Every one of its
//   broadcasts is already handed to c.executionCtx.waitUntil on the same line, so the request never awaits one (checked below).
// PENDING: request-path awaits outside this lane's scope, named so they are
//   not forgotten. Remove an entry once its function is fixed.
const QUEUE_ONLY = {
  'bulkDeleteEngine.ts': ['runBulkDeleteJob', 'runProductDeleteChunk', 'publishContactsDelete'],
  'importEngine.ts': ['applyStockActionsContinuation', 'runImportApply'],
}
const NOTIFIERS = {
  'customerGenderRestoration.ts': ['announceCustomerGenderRestoration'],
  'returnBulkAction.ts': ['announceReturnBulkAction'],
  'returnLegacyConvert.ts': ['announceLegacyReturnConversion'],
  'saleBulkStatus.ts': ['announceBulkStatus'],
  'saleBulkUpdate.ts': ['announceSaleBulkUpdate'],
  'saleSettlementAction.ts': ['announceSaleSettlementAction'],
  'stockInLineEdit.ts': ['announceStockInLineEdit'],
  'stockLotAdjustment.ts': ['announceStockLotSet'],
  'stockSession.ts': ['announceStockSession'],
  'transferOperation.ts': ['announceTransferOperation'],
}
const THREADED = {
  'generalCustomerMembershipRepair.ts': ['refreshGeneralCustomerMembershipRepair'],
  'generalCustomerRepair.ts': ['refreshGeneralCustomerRepair'],
  'createFold.ts': ['foldCreateWithStockInWrite', 'foldCreateWithStockInResponse'],
  // checkDeviceTrust hands the admin bell's device_pending alert to the sign-in request's waitUntil (routes/auth.ts passes it).
  'deviceTrust.ts': ['notifyDevicePending'],
  'reviewApply.ts': ['notify'],
  'telegramTopicSetting.ts': ['saveTelegramTopicSetting'],
}
const HANDLERS = {
  // 6.0.958: the one-step exchange create, called from inside POST /api/returns.
  'returnExchangeCreate.ts': ['createExchangeReturnV1'],
}
// RECORDERS: W3 Slice A round 2. An applier RECORDS its broadcasts on ctx.effects; routes/actionHistory.ts sends them in waitUntil after its one awaited
//   bump. The function awaits a broadcast only when no effects collector is given (a unit test calling run() directly).
const RECORDERS = {
  'undoAppliers.ts': ['announceChange'],
}
const PENDING = {
  // The create-fold without a starting quantity (POST /api/products and an approved queued create) awaits its
  // cache bump and broadcast; it moved here from routes/products.ts unchanged. The fold WITH a quantity
  // (foldCreateWithStockInWrite) is threaded.
  'createFold.ts': ['foldCreateIntoExisting'],
}
const classes = { QUEUE_ONLY, NOTIFIERS, THREADED, HANDLERS, RECORDERS, PENDING }
const classOf = (file, unit) => Object.keys(classes).find((name) => (classes[name][file] || []).includes(unit))

const libDir = path.join(src, 'lib')
const libs = tsFiles(libDir)
const unclassified = []
const found = new Set()
for (const { file, lines } of libs) {
  lines.forEach((line, i) => {
    if (isComment(line) || !CALL.test(line)) return
    const unit = unitOf(lines, i)
    found.add(`${file}:${unit}`)
    if (!classOf(file, unit)) unclassified.push(`lib/${file}:${i + 1} (${unit})`)
  })
}
assert.deepEqual(unclassified, [],
  `lib functions that broadcast must take a waitUntil or be classified in this test: ${unclassified.join(', ')}`)

for (const [name, table] of Object.entries(classes)) for (const [file, units] of Object.entries(table)) for (const unit of units) {
  if (found.has(`${file}:${unit}`)) continue
  // A fixed PENDING entry is reported, not failed, so the owning lane's fix
  // does not turn this test red; every other stale entry would re-permit a
  // future blocking broadcast, so it fails.
  if (name === 'PENDING') console.log(`note: PENDING lib/${file}:${unit} no longer broadcasts -- drop the entry`)
  else assert.fail(`${name} entry lib/${file}:${unit} no longer broadcasts -- drop the entry`)
}

// Code only: comments name these functions in prose ("see runImportApply(...)").
const codeOnly = (lines) => lines.filter((line) => !isComment(line)).map((line) => line.replace(/\s\/\/ .*$/, '')).join('\n')
const routeText = routes.map(({ file, lines }) => ({ file, text: codeOnly(lines) }))
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

for (const [file, units] of Object.entries(QUEUE_ONLY)) for (const unit of units) {
  for (const route of routeText) {
    assert.ok(!new RegExp(`\\b${escape(unit)}\\(`).test(route.text), `queue-only ${file}:${unit} must not be called from routes/${route.file}`)
  }
}

for (const [file, units] of Object.entries(NOTIFIERS)) for (const unit of units) {
  let callers = 0
  for (const route of routeText) {
    assert.ok(!new RegExp(`await\\s+(?:\\w+\\.)?${escape(unit)}\\(`).test(route.text), `routes/${route.file} awaits notifier ${file}:${unit}; hand it to waitUntil`)
    callers += (route.text.match(new RegExp(`\\b${escape(unit)}\\(`, 'g')) || []).length
  }
  assert.ok(callers > 0, `notifier ${file}:${unit} has no route caller -- reclassify it`)
}

for (const [file, units] of Object.entries(THREADED)) {
  const lines = libs.find((lib) => lib.file === file).lines
  for (const unit of units) {
    const body = unitText(lines, unit)
    assert.match(body, /if \(waitUntil\) waitUntil\(\w+\)\s*\n?\s*else await \w+/, `${file}:${unit} defers to waitUntil when one is given`)
  }
}

for (const [file, units] of Object.entries(RECORDERS)) {
  const lines = libs.find((lib) => lib.file === file).lines
  for (const unit of units) {
    assert.match(unitText(lines, unit), /if \(ctx\.effects\) \{ ctx\.effects\.broadcasts\.push\(/, `${file}:${unit} records onto the route's collector when one is given`)
  }
}
const historyRoute = routes.find((route) => route.file === 'actionHistory.ts').lines.join('\n')
assert.match(historyRoute, /waitUntil\(\(async \(\) => \{[^\n]*pending\.map\(\(event\) => broadcast\(/, 'the History route sends the recorded broadcasts in waitUntil')

for (const [file, units] of Object.entries(HANDLERS)) {
  const lines = libs.find((lib) => lib.file === file).lines
  for (const unit of units) {
    let broadcasts = 0
    lines.forEach((line, i) => {
      if (isComment(line) || !CALL.test(line) || unitOf(lines, i) !== unit) return
      broadcasts += 1
      assert.match(line, /c\.executionCtx\.waitUntil\(broadcast\(/, `lib/${file}:${i + 1} (${unit}) hands its broadcast to the request's waitUntil`)
    })
    assert.ok(broadcasts > 0, `handler ${file}:${unit} broadcasts nothing -- drop the entry`)
  }
  // ...and a route really calls it, so the entry is not dead.
  for (const unit of units) assert.ok(routeText.some((route) => new RegExp(`\\b${escape(unit)}\\(`).test(route.text)), `a route calls handler ${file}:${unit}`)
}

// The routes that own a threaded function must actually pass the request's
// waitUntil, or the threading is dead code.
const THREADED_ENTRY_POINTS = [
  ['reviewQueue.ts', 'applyApprovedPendingAction'],
  ['system.ts', 'refreshGeneralCustomerMembershipRepair'],
  ['system.ts', 'refreshGeneralCustomerRepair'],
  // saveTelegramTopicSetting reaches the route as the webhook's writer, with the request's waitUntil beside it.
  ['telegram.ts', 'handleTelegramWebhook'],
  // The create-fold with a starting quantity: the route hands the request's waitUntil to the helper that announces it.
  ['products.ts', 'foldCreateWithStockInResponse'],
]
for (const [file, fn] of THREADED_ENTRY_POINTS) {
  const lines = routes.find((route) => route.file === file).lines
  const calls = lines.map((line, i) => ({ line, i })).filter(({ line }) => new RegExp(`\\b${escape(fn)}\\(`).test(line) && !/^import /.test(line))
  assert.ok(calls.length > 0, `routes/${file} calls ${fn}`)
  for (const { i } of calls) {
    assert.match(lines.slice(i, i + 2).join('\n'), /c\.executionCtx\.waitUntil\(/, `routes/${file}:${i + 1} passes the request's waitUntil to ${fn}`)
  }
}

console.log('broadcast hub APAC guard: PASS')
