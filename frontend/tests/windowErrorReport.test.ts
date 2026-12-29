// An error nobody catches reaches our server, once per tab and message, from the staff app and the public website
// (runtime/windowErrorReport.ts). Before this only errors while drawing did, so a button that did nothing left no trace.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installWindowErrorReport, reportableWindowError } from '../src/runtime/windowErrorReport.ts'
import { reportClientCrash } from '../src/utils/clientCrashReport.ts'

const fault = new TypeError("Cannot read properties of undefined (reading 'total')")
assert.equal(reportableWindowError(fault), fault, 'the real error, with its stack')
assert.equal(reportableWindowError('boom')?.message, 'boom')
assert.equal(reportableWindowError(undefined, 'Uncaught Error: x is not a function')?.message, 'Uncaught Error: x is not a function')

for (const [name, value, message] of [
  ['an answer of our server', Object.assign(new Error('Not enough stock'), { status: 409, code: 'insufficient_stock' }), ''],
  ['our own refusal before sending', Object.assign(new Error('Please wait'), { code: 'actor_session_quarantined' }), ''],
  ['no connection (Chrome)', new TypeError('Failed to fetch'), ''],
  ['no connection (Safari)', new TypeError('Load failed'), ''],
  ['no connection (Firefox)', new TypeError('NetworkError when attempting to fetch resource.'), ''],
  ['a page part that did not load', new TypeError('Failed to fetch dynamically imported module: https://shop.example/assets/a.js'), ''],
  ['a stopped request', new DOMException('The user aborted a request.', 'AbortError'), ''],
  ['a time limit', new DOMException('signal timed out', 'TimeoutError'), ''],
  ['a remark of the browser', undefined, 'ResizeObserver loop completed with undelivered notifications.'],
  ['a script of another site', undefined, 'Script error.'],
  ['no connection (iPhone app)', new Error('The Internet connection appears to be offline.'), ''],
  ['no connection (iPhone app, server away)', new Error('Could not connect to the server.'), ''],
  ['a page part that did not load (Safari)', new TypeError('Importing a module script failed.'), ''],
  ['a stopped request (Safari)', new TypeError('cancelled'), ''],
  ['the browser inside another app', new Error('Java object is gone'), ''],
  ['the same on an iPhone', undefined, "ReferenceError: Can't find variable: _AutofillCallbackHandler"],
  ['nothing', undefined, ''],
] as Array<[string, unknown, string]>) assert.equal(reportableWindowError(value, message), null, name)

const stored = new Map<string, string>()
function openTab() {
  const listeners = new Map<string, (event: unknown) => void>()
  const sent: string[] = []
  installWindowErrorReport({
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener) },
    sessionStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } },
  } as unknown as Window, (error) => { sent.push(error.message) })
  return { sent, press: (error: Error) => listeners.get('error')!({ error, message: error.message }), reject: (reason: unknown) => listeners.get('unhandledrejection')!({ reason }) }
}
const tab = openTab()
for (let i = 0; i < 3; i += 1) tab.press(new Error('the same button'))
tab.reject(new Error('a promise nobody waits for'))
tab.reject(undefined)
assert.deepEqual(tab.sent, ['the same button', 'a promise nobody waits for'])
assert.equal(reportableWindowError(new Error('cancelled sale could not be shown'))?.message, 'cancelled sale could not be shown', 'only the bare word is a stopped request')
const again = openTab()
for (const name of ['the same button', 'c', 'd', 'e', 'f']) again.press(new Error(name))
assert.deepEqual(again.sent, ['c', 'd', 'e'], 'a reload does not start again, and five in all is the end')
Object.assign(globalThis, { __FRONTEND_BUILD_REVISION__: 'abcdef1' })
const updated = openTab()
updated.press(new Error('what the new version breaks'))
assert.deepEqual(updated.sent, ['what the new version breaks'], 'a new version has its own five')
delete (globalThis as Record<string, unknown>).__FRONTEND_BUILD_REVISION__

// What is sent: message, stack, page id and version, never the address of the page.
const realFetch = globalThis.fetch
let body: Record<string, unknown> = {}
globalThis.fetch = (async (_url: string, init: RequestInit) => { body = JSON.parse(String(init.body)); throw new Error('offline') }) as unknown as typeof fetch
await reportClientCrash(fault, 'public-window')
globalThis.fetch = realFetch
assert.deepEqual(Object.keys(body), ['message', 'stack', 'page', 'release'])

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')
assert.match(read('../src/AdminRoot.tsx'), /installWindowErrorReport\(window, .*'admin-window'/)
assert.match(read('../src/PublicCatalogRoot.tsx'), /installWindowErrorReport\(window, .*'public-window'/)

console.log('PASS errors nobody catches are reported once per tab, and what is no fault of the page is not')
