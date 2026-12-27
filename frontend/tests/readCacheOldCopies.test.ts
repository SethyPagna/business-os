// Every page load stores its read cache under its own id, so the copies of
// earlier openings are deleted at the first use of the store: by key only,
// because the values are large (the product search list is about 0.8 MB).
//
// Run: node tests/readCacheOldCopies.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as httpState from '../src/api/httpState.ts'
import * as signout from '../src/api/unresolvedSignout.ts'

function loadModule(path: string, dependencies: Record<string, unknown>): any {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const exports = {}
  new Function('exports', 'require', code)(exports, (name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`)
    return dependencies[name]
  })
  return exports
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

const rows = new Map<string, string>()
let valueReads = 0
const row = (key: string) => ({ key, get value() { valueReads++; return rows.get(key) } })
const db = { settings: {
  get: async (key: string) => (rows.has(key) ? row(key) : undefined),
  put: async (entry: { key: string; value: string }) => { rows.set(entry.key, entry.value) },
  delete: async (key: string) => { rows.delete(key) },
  // The device store loads every value for this.
  toArray: async () => { valueReads += rows.size; return [...rows.keys()].map(row) },
  where: (index: string) => {
    assert.equal(index, 'key')
    return { startsWith: (prefix: string) => ({ primaryKeys: async () => [...rows.keys()].filter((key) => key.startsWith(prefix)) }) }
  },
  bulkDelete: async (keys: string[]) => { keys.forEach((key) => rows.delete(key)) },
} }

// A page load is a fresh copy of both modules: a new runtime id, the same device store.
function pageLoad(store: unknown = db) {
  const scopes = loadModule('../src/api/actorReadScope.ts', { './httpState.ts': httpState, './unresolvedSignout.ts': signout })
  const cache = loadModule('../src/api/queryCache.ts', {
    './actorReadScope.ts': scopes,
    './lazyLocalDb.ts': { getLocalDb: async () => store },
  })
  return { scopes, cache }
}

let failed = 0
async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  rows.clear()
  valueReads = 0
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${(error as Error).message.split('\n')[0]}`)
  }
}

const others = ['exchange_rate', 'businessos_device_settings', 'read_cache', 'read_cachex:v2:a', 'Read_cache:v2:a', 'note about read_cache:v2:a']

await runTest('after 50 page loads one copy of the search list exists', async () => {
  others.forEach((key) => rows.set(key, 'kept'))
  rows.set('read_cache:products:search-index', 'from before keys carried an id')
  let last = ''
  for (let i = 0; i < 50; i++) {
    const { cache } = pageLoad()
    await cache.writeCachedQueryResult('products:search-index', { load: i })
    await flush()
    last = cache.buildQueryCacheStorageKey('products:search-index')
  }
  assert.deepEqual([...rows.keys()].filter((key) => key.startsWith('read_cache:')), [last])
  assert.deepEqual([...rows.keys()].filter((key) => !key.startsWith('read_cache:')), others, 'other rows are untouched')
  assert.equal(valueReads, 0, 'no stored value was read')
})

await runTest('a first read deletes the copies of earlier loads, not this load\'s own rows', async () => {
  const first = pageLoad().cache
  await first.writeCachedQueryResult('products:get:a', [1])
  const second = pageLoad().cache
  assert.equal(await second.readCachedQueryResult('products:get:a'), null)
  await flush()
  assert.equal(rows.size, 0)
  await second.writeCachedQueryResult('products:get:a', [2])
  assert.deepEqual(await second.readCachedQueryResult('products:get:a'), [2])
  // The tab that was open first only misses its copy and can store it again.
  assert.equal(await first.readCachedQueryResult('products:get:a'), null)
  await first.writeCachedQueryResult('products:get:a', [3])
  assert.deepEqual(await first.readCachedQueryResult('products:get:a'), [3])
})

await runTest('clearing removes the same rows as before and reads no value', async () => {
  const prefixes = ['products:search:', ' customers:get: ', 'a.*(b)', 'ទំនិញ', '']
  // The rule as it was, over every row of the store.
  const oldRule = (keys: string[]) => keys.filter((key) => key.startsWith('read_cache:')
    && prefixes.map((prefix) => prefix.trim()).filter(Boolean).some((prefix) => key.includes(prefix)))
  const { cache } = pageLoad()
  await cache.clearCachedQueryResults(['first use'])
  await flush()
  const own = cache.buildQueryCacheStorageKey('x').slice(0, -1)
  const mixed = [
    ...others, 'products:search:not-cached',
    `${own}products:search:a`, `${own}products:search`, `${own}products:get:products:search:`,
    `${own}customers:get:?q=%_`, `${own}a.*(b)`, `${own}aXXb`, `${own}ទំនិញ:😀`, `${own}x\uffff`,
    'read_cache:products:search:legacy', 'read_cache:v2:other-load:0:customers:get:',
  ]
  mixed.forEach((key) => rows.set(key, 'x'))
  const expected = mixed.filter((key) => !oldRule(mixed).includes(key))
  assert.ok(oldRule(mixed).length >= 5 && expected.length >= 8, 'the set separates match from no match')
  await cache.clearCachedQueryResults(prefixes)
  assert.deepEqual([...rows.keys()], expected)
  assert.equal(valueReads, 0, 'no stored value was read')
})

await runTest('a store that is missing or throws leaves the app working', async () => {
  const fail = () => { throw new Error('store closed') }
  const reject = async () => fail()
  const stores = [
    {},
    { settings: { get: reject, put: reject, delete: reject, where: fail, bulkDelete: reject } },
    { settings: { ...db.settings, where: () => ({ startsWith: () => ({ primaryKeys: reject }) }) } },
    { settings: { ...db.settings, bulkDelete: reject } },
  ]
  for (const store of stores) {
    rows.set('read_cache:v2:old:0:k', 'x')
    const { cache } = pageLoad(store)
    await cache.writeCachedQueryResult('k', 1)
    await cache.readCachedQueryResult('k')
    await cache.clearCachedQueryResults(['k'])
    await flush()
  }
})

await runTest('a key query that never answers holds no read or write back', async () => {
  const hanging = () => ({ startsWith: () => ({ primaryKeys: () => new Promise<string[]>(() => {}) }) })
  const { cache } = pageLoad({ settings: { ...db.settings, where: hanging } })
  await cache.writeCachedQueryResult('k', 1)
  assert.equal(await cache.readCachedQueryResult('k'), 1)
})

if (failed) process.exit(1)
