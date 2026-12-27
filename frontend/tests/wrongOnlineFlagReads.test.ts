// A list never becomes empty because the browser says it is offline. navigator.onLine can be false with a working server (a VPN,
// an iPhone home-screen app): the read then asks the server like any other. Without a signal the read fails, so the page keeps the
// rows it shows and says why. Before this, both cases answered the empty copy of this device as if there were no sales at all.
import assert from 'node:assert/strict'

const storage = (): Storage => {
  const values = new Map<string, string>()
  return {
    get length() { return values.size }, clear: () => values.clear(), key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, String(v)) }, removeItem: (k: string) => { values.delete(k) },
  }
}
const navigatorState = { onLine: false, userAgent: 'node-test', language: 'en' }
const win = Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval, navigator: navigatorState, localStorage: storage(), sessionStorage: storage(), location: { origin: 'https://till.example.test', hostname: 'till.example.test', port: '' } })
Object.assign(globalThis, { window: win })
Object.defineProperty(globalThis, 'navigator', { value: navigatorState, configurable: true })

const { route, setSyncServerUrl, cacheClearAll, __resetApiHealthForTests } = await import('../src/api/http.ts')

let failed = 0
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}
const realFetch = globalThis.fetch
globalThis.fetch = (async () => { throw new TypeError('Failed to fetch') }) as typeof fetch
const noSignal = async (): Promise<unknown[]> => { throw new TypeError('Failed to fetch') }
const rows = [{ id: 1 }, { id: 2 }]
let asked = 0
const read = (server: () => Promise<unknown[]>, local: unknown[]) => route('sales:list', async () => { asked += 1; return server() }, async () => local)

try {
  setSyncServerUrl('https://till.example.test')
  for (const onLine of [false, true]) {
    const say = `navigator.onLine ${onLine}`
    const start = () => { navigatorState.onLine = onLine; asked = 0; cacheClearAll(); __resetApiHealthForTests() }
    await check(`${say}, the server answers: its rows are shown`, async () => {
      start()
      assert.deepEqual(await read(async () => rows, []), rows)
      assert.equal(asked, 1)
    })
    await check(`${say}, no signal and nothing on this device: the read fails, it does not say "no sales"`, async () => {
      start()
      await assert.rejects(read(noSignal, []), /Failed to fetch/)
      await assert.rejects(read(noSignal, []), /Failed to fetch/, 'and the empty answer was not kept')
    })
    await check(`${say}, no signal but rows on this device: those are shown`, async () => {
      start()
      assert.deepEqual(await read(noSignal, rows), rows)
    })
  }
} finally {
  globalThis.fetch = realFetch
}
if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1) }
console.log('\nwrongOnlineFlagReads: all checks passed')
process.exit(0)
