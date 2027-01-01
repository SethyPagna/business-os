// The sign-in marker (localStorage 'business-os:portal-signed-in') lets every tab keep Google's translate script off without asking the
// Worker. This runs the real usePortalAccount hook against a fake storage and a fake Worker API:
//   - who sets and clears the marker (compare-and-clear, never a blind clear);
//   - the writing tab updates its own state (it gets no storage event);
//   - a failed first check never reads as "signed out"; a 428 is a live session;
//   - storage / pageshow / visibilitychange / resume only re-read the marker: zero requests.
//
// Run: node tests/portalSignedInMarker.test.ts
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import fs from 'node:fs'
import * as options from '../src/components/catalog/portalSignedInMarker.ts'
import { portalTranslateAllowed } from '../src/components/catalog/portalLanguageOptions.ts'
import * as account from '../src/components/catalog/portalAccount.ts'

const failures: string[] = []
const check = async (name: string, run: () => void | Promise<void>) => {
  try { await run() } catch (error) { failures.push(`${name}: ${(error as Error).message.split('\n')[0]}`) }
}

class MemoryNode {
  nodeType: number; nodeName: string; tagName: string; ownerDocument: unknown
  namespaceURI = 'http://www.w3.org/1999/xhtml'; parentNode: MemoryNode | null = null
  childNodes: MemoryNode[] = []; style = {}; nodeValue = ''
  constructor(type: number, name: string, doc: unknown) { this.nodeType = type; this.nodeName = name; this.tagName = name; this.ownerDocument = doc }
  appendChild(child: MemoryNode) { child.parentNode = this; this.childNodes.push(child); return child }
  insertBefore(child: MemoryNode, before: MemoryNode) { child.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(before), 0, child); return child }
  removeChild(child: MemoryNode) { this.childNodes.splice(this.childNodes.indexOf(child), 1); child.parentNode = null; return child }
  addEventListener() {} removeEventListener() {} setAttribute() {} removeAttribute() {}
  get firstChild() { return this.childNodes[0] || null }
  set textContent(_text: string) { this.childNodes = [] }
}
const docEvents = new EventTarget()
const doc: Record<string, unknown> = { nodeType: 9, visibilityState: 'visible', addEventListener: docEvents.addEventListener.bind(docEvents), removeEventListener: docEvents.removeEventListener.bind(docEvents), dispatchEvent: docEvents.dispatchEvent.bind(docEvents) }
doc.createElement = (name: string) => new MemoryNode(1, name.toUpperCase(), doc)
doc.createElementNS = (_ns: string, name: string) => (doc.createElement as (n: string) => MemoryNode)(name)
doc.createTextNode = (text: string) => { const node = new MemoryNode(3, '#text', doc); node.nodeValue = text; return node }
doc.documentElement = (doc.createElement as (n: string) => MemoryNode)('html')
doc.body = (doc.createElement as (n: string) => MemoryNode)('body')
doc.activeElement = doc.body
const winEvents = new EventTarget()
const win: Record<string, unknown> = {
  document: doc, HTMLElement: MemoryNode, HTMLIFrameElement: class {}, location: { pathname: '/', hash: '', search: '' },
  addEventListener: winEvents.addEventListener.bind(winEvents), removeEventListener: winEvents.removeEventListener.bind(winEvents), dispatchEvent: winEvents.dispatchEvent.bind(winEvents),
}
doc.defaultView = win
Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })

const KEY = options.PORTAL_SIGNED_IN_KEY
let store = new Map<string, string>()
const useStore = (initial: Record<string, string> = {}) => {
  store = new Map(Object.entries(initial))
  win.localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) }, removeItem: (key: string) => { store.delete(key) } }
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const refusal = (status: number, code = '') => Object.assign(new Error('refused'), { status, code })
const profile = { account: { membershipId: 'M1', name: 'Sok', email: null } }

type Hook = ReturnType<typeof account.usePortalAccount>
let latest!: Hook
const renders: Array<{ marker: string; sessionKnown: boolean }> = []
const lists = { items: [], setAll() {} }
function Probe() {
  latest = account.usePortalAccount(lists, lists, (_key: string, fallback?: string) => fallback ?? '')
  renders.push({ marker: latest.marker, sessionKnown: latest.sessionKnown })
  return null
}
async function mount(api: Record<string, unknown>) {
  renders.length = 0
  win.api = api
  const root = createRoot((doc.createElement as (n: string) => MemoryNode)('div') as unknown as Element)
  await act(async () => root.render(React.createElement(Probe)))
  return { unmount: () => act(async () => root.unmount()) }
}
const storageEvent = (key: string | null) => Object.assign(new Event('storage'), { key })

await check('the helpers: absent, present, unreadable; every write is a new value; compare-and-clear', () => {
  useStore()
  assert.equal(options.readPortalSignedIn(), 'absent')
  const first = options.markPortalSignedIn()
  const second = options.markPortalSignedIn()
  assert.equal(options.readPortalSignedIn(), 'present')
  assert.notEqual(first, second, 'two writes in the same millisecond still differ, so other tabs always get an event')
  options.clearPortalSignedIn(first)
  assert.equal(options.readPortalSignedIn(), 'present', 'an older value does not clear a newer write')
  options.clearPortalSignedIn(second)
  assert.equal(options.readPortalSignedIn(), 'absent')
  options.markPortalSignedIn()
  options.clearPortalSignedIn()
  assert.equal(options.readPortalSignedIn(), 'absent', 'a plain clear always clears')
  win.localStorage = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } }
  assert.equal(options.readPortalSignedIn(), 'unreadable')
  assert.equal(options.readPortalSignedInValue(), null)
  assert.equal(options.markPortalSignedIn(), '')
  assert.doesNotThrow(() => options.clearPortalSignedIn())
  win.localStorage = undefined
  assert.equal(options.readPortalSignedIn(), 'unreadable', 'no localStorage at all')
})

await check('the first render already knows the marker', async () => {
  useStore({ [KEY]: '1' })
  const view = await mount({ getPortalAccountMe: () => new Promise(() => {}) })
  assert.equal(renders[0].marker, 'present')
  assert.equal(renders[0].sessionKnown, false)
  await view.unmount()
})

await check('a session found on load sets the marker', async () => {
  useStore()
  const view = await mount({ getPortalAccountMe: async () => profile })
  assert.equal(latest.sessionKnown, true)
  assert.equal(latest.marker, 'present')
  assert.ok(store.get(KEY))
  await view.unmount()
})

await check('a sign-in refused because the network used its minute up is said in words of the page; any other refusal in the words of the Worker', async () => {
  useStore()
  for (const [code, words] of [['request_rate_limited', 'The website is busy. Try again in one minute.'], ['locked', 'refused']]) {
    const view = await mount({ getPortalAccountMe: async () => ({ account: null }), signinPortalAccount: async () => { throw refusal(429, code) } })
    await act(async () => { assert.equal(await latest.signIn({}), false) })
    assert.equal(latest.error, words)
    await view.unmount()
  }
})

await check('a real "signed out" answer clears an OLD marker, but only when it is unchanged since the check was sent', async () => {
  useStore({ [KEY]: '1000' })
  const view = await mount({ getPortalAccountMe: async () => ({ account: null }) })
  assert.equal(latest.sessionKnown, true)
  assert.equal(store.has(KEY), false)
  assert.equal(latest.marker, 'absent')
  await view.unmount()

  useStore({ [KEY]: '1000' })
  const pending = deferred<unknown>()
  const second = await mount({ getPortalAccountMe: () => pending.promise })
  store.set(KEY, 'written-by-another-tab')
  await act(async () => pending.resolve({ account: null }))
  assert.equal(store.get(KEY), 'written-by-another-tab', 'a newer write by another tab stays')
  assert.equal(latest.marker, 'present')
  await second.unmount()

  useStore()
  const third = await mount({ getPortalAccountMe: async () => ({ account: null }) })
  assert.equal(store.has(KEY), false, 'no marker, nothing written')
  await third.unmount()
})

await check('R10: a young marker survives a load-time "signed out" answer; an old, unparsable or far-future one is cleared', async () => {
  const age = options.portalSignedInMarkerAgeMs
  const fresh = options.PORTAL_SIGNED_IN_FRESH_MS
  assert.equal(age('1000', 5000), 4000)
  assert.equal(age('1000..', 5000), 4000, 'trailing dots from a same-millisecond write')
  assert.equal(age('9000', 5000), 0, 'a clock a little ahead reads as young')
  // F1: a value that can never grow old would leave a guest with translation off for good, so it reads as old.
  assert.equal(age('abc', 5000), Infinity, 'not a timestamp')
  assert.equal(age(null, 5000), Infinity)
  assert.equal(age(String(5000 + fresh + 1), 5000), Infinity, 'dated further ahead than the fresh window: the clock was set back')
  assert.equal(age(String(5000 + fresh), 5000), 0, 'exactly the window ahead is still young')
  const cases: Array<[string, string, boolean]> = [
    ['young', String(Date.now() - 1000), true],
    ['young with a dot', `${Date.now()}.`, true],
    ['a little ahead', String(Date.now() + 30_000), true],
    ['unparsable', 'written-by-a-new-build', false],
    ['far ahead', String(Date.now() + fresh + 60_000), false],
    ['old', String(Date.now() - fresh - 5000), false],
  ]
  for (const [name, value, survives] of cases) {
    useStore({ [KEY]: value })
    const view = await mount({ getPortalAccountMe: async () => ({ account: null }) })
    assert.equal(latest.sessionKnown, true, name)
    assert.equal(store.has(KEY), survives, `${name}: marker survives = ${survives}`)
    await view.unmount()
  }
  // Control: without the age rule the same unchanged young value IS cleared by the compare-and-clear, so the survival above is the rule's doing.
  useStore({ [KEY]: String(Date.now()) })
  const young = options.readPortalSignedInValue()
  options.clearPortalSignedIn(young ?? undefined)
  assert.equal(store.has(KEY), false, 'control: the unconditional compare-and-clear removes a young marker')
})

await check('a FAILED first check keeps translation off: not known, marker untouched', async () => {
  for (const failure of [new Error('offline'), refusal(500), refusal(503, 'database_unavailable')]) {
    useStore({ [KEY]: 'kept' })
    const view = await mount({ getPortalAccountMe: async () => { throw failure } })
    assert.equal(latest.ready, true, 'ready stays for its other users')
    assert.equal(latest.sessionKnown, false, 'but the session is not known')
    assert.equal(latest.account, null)
    assert.equal(store.get(KEY), 'kept', 'a failed check changes nothing')
    await view.unmount()
  }
  useStore()
  const view = await mount({ getPortalAccountMe: async () => { throw refusal(503) } })
  assert.equal(latest.sessionKnown, false)
  assert.equal(store.has(KEY), false, 'and writes nothing')
  assert.equal(allowed(), false, 'the rule stays closed for a guest whose check failed')
  await view.unmount()
})

function allowed() {
  return portalTranslateAllowed({ sessionReady: latest.sessionKnown, signedIn: !!latest.account || latest.consentRenewal, accountOpen: false, marker: latest.marker })
}

await check('a 428 portal_consent_required answer is a live session: known, marker set, counts as signed in', async () => {
  useStore()
  const view = await mount({ getPortalAccountMe: async () => { throw refusal(428, account.CONSENT_RENEWAL_CODE) } })
  assert.equal(latest.sessionKnown, true)
  assert.equal(latest.consentRenewal, true)
  assert.equal(latest.marker, 'present')
  assert.ok(store.get(KEY))
  assert.equal(allowed(), false)
  await act(async () => latest.dismissConsentRenewal())
  assert.equal(latest.marker, 'present', 'dismissing the prompt keeps the session, so the marker stays')
  assert.equal(allowed(), false)
  await view.unmount()
})

await check('a sign-in sets the marker BEFORE the request and again on success; this tab sees it', async () => {
  useStore()
  let seenAtSend: string | null = null
  const view = await mount({
    getPortalAccountMe: async () => ({ account: null }),
    signinPortalAccount: async () => { seenAtSend = store.get(KEY) ?? null; return profile },
  })
  const afterLoad = store.get(KEY)
  assert.equal(afterLoad, undefined)
  let ok = false
  await act(async () => { ok = await latest.signIn({}) })
  assert.equal(ok, true)
  assert.ok(seenAtSend, 'set before the network call')
  assert.notEqual(store.get(KEY), seenAtSend, 'written again on success')
  assert.equal(latest.marker, 'present')
  assert.equal(allowed(), false)
  await view.unmount()
})

await check('a failed sign-in or sign-up: cleared only for a definite 4xx refusal that this tab alone wrote', async () => {
  const run = async (initial: Record<string, string>, fail: (state: { store: Map<string, string> }) => unknown, method: 'signIn' | 'signUp' = 'signIn') => {
    useStore()
    const failing = async () => { throw fail({ store }) }
    const view = await mount({ getPortalAccountMe: async () => ({ account: null }), signinPortalAccount: failing, signupPortalAccount: failing })
    for (const [key, value] of Object.entries(initial)) store.set(key, value)
    const before = store.get(KEY) ?? null
    let ok = true
    await act(async () => { ok = await latest[method]({}) })
    assert.equal(ok, false)
    const result = { value: store.get(KEY) ?? null, marker: latest.marker, before }
    await view.unmount()
    return result
  }
  const refused = await run({}, () => refusal(401, 'bad_credentials'))
  assert.equal(refused.value, null, 'a 401 with nothing before: cleared')
  assert.equal(refused.marker, 'absent', 'and this tab sees it')
  assert.equal((await run({}, () => refusal(409, 'exists'), 'signUp')).value, null, 'a refused sign-up too')
  assert.ok((await run({}, () => new Error('Failed to fetch'))).value, 'a network error: the server may have made the session')
  assert.ok((await run({}, () => refusal(500))).value, '5xx: kept')
  assert.ok((await run({}, () => refusal(504))).value, 'timeout-like 5xx: kept')
  assert.ok((await run({}, () => refusal(428, account.CONSENT_RENEWAL_CODE))).value, 'a consent-required answer means a live session: kept')
  assert.ok((await run({ [KEY]: 'someone-signed-in' }, () => refusal(401))).value, 'a marker that was already there is never cleared')
  assert.equal((await run({}, ({ store: s }) => { s.set(KEY, 'another-tab'); return refusal(401) })).value, 'another-tab', 'a newer write by another tab stays')
})

await check('sign-out clears the marker and this tab sees it at once; a failed sign-out keeps it', async () => {
  useStore()
  const view = await mount({ getPortalAccountMe: async () => profile, signoutPortalAccount: async () => ({}) })
  assert.equal(latest.marker, 'present')
  await act(async () => { await latest.signOut() })
  assert.equal(store.has(KEY), false)
  assert.equal(latest.marker, 'absent', 'no storage event reaches the writing tab, so the hook updates itself')
  assert.equal(latest.account, null)
  assert.equal(allowed(), true, 'translation can resume without a reload')
  await view.unmount()

  useStore()
  const failing = await mount({ getPortalAccountMe: async () => profile, signoutPortalAccount: async () => { throw new Error('offline') } })
  await act(async () => { await latest.signOut() })
  assert.ok(store.get(KEY), 'the session may still be alive')
  assert.equal(latest.marker, 'present')
  await failing.unmount()
})

await check('consent renewal success writes the marker', async () => {
  useStore()
  const view = await mount({ getPortalAccountMe: async () => { throw refusal(428, account.CONSENT_RENEWAL_CODE) }, renewPortalConsent: async () => profile })
  store.delete(KEY)
  await act(async () => { await latest.renewConsent({}) })
  assert.ok(store.get(KEY))
  assert.equal(latest.marker, 'present')
  await view.unmount()
})

await check('storage, pageshow, visibilitychange and resume only re-read the marker, and add zero requests', async () => {
  useStore()
  const calls: string[] = []
  const api: Record<string, unknown> = {}
  for (const name of ['getPortalAccountMe', 'signinPortalAccount', 'signupPortalAccount', 'signoutPortalAccount', 'renewPortalConsent', 'getPortalCart', 'savePortalCart', 'getPortalWishlist', 'savePortalWishlist']) {
    api[name] = async () => { calls.push(name); return name === 'getPortalAccountMe' ? { account: null } : {} }
  }
  const view = await mount(api)
  assert.deepEqual(calls, ['getPortalAccountMe'], 'the one load-time check')
  assert.equal(latest.marker, 'absent')

  store.set(KEY, 't1')
  await act(async () => { winEvents.dispatchEvent(storageEvent('some-other-key')) })
  assert.equal(latest.marker, 'absent', 'an unrelated key is ignored')
  await act(async () => { winEvents.dispatchEvent(storageEvent(KEY)) })
  assert.equal(latest.marker, 'present', 'storage event for the marker key')
  store.delete(KEY)
  await act(async () => { winEvents.dispatchEvent(storageEvent(null)) })
  assert.equal(latest.marker, 'absent', 'localStorage.clear() has key null')

  store.set(KEY, 't2')
  await act(async () => { winEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false })) })
  assert.equal(latest.marker, 'present', 'any pageshow, persisted or not')
  store.delete(KEY)
  await act(async () => { winEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) })
  assert.equal(latest.marker, 'absent')

  store.set(KEY, 't3')
  doc.visibilityState = 'hidden'
  await act(async () => { docEvents.dispatchEvent(new Event('visibilitychange')) })
  assert.equal(latest.marker, 'absent', 'hidden: nothing to do')
  doc.visibilityState = 'visible'
  await act(async () => { docEvents.dispatchEvent(new Event('visibilitychange')) })
  assert.equal(latest.marker, 'present')

  store.delete(KEY)
  await act(async () => { docEvents.dispatchEvent(new Event('resume')) })
  assert.equal(latest.marker, 'absent', 'a frozen tab waking up')

  await act(async () => { winEvents.dispatchEvent(new Event('focus')) })
  assert.deepEqual(calls, ['getPortalAccountMe'], 'no event reached the network')
  await view.unmount()

  store.set(KEY, 't4')
  await act(async () => { winEvents.dispatchEvent(storageEvent(KEY)) })
  assert.deepEqual(calls, ['getPortalAccountMe'], 'listeners are removed on unmount')
})

// A browser that reads storage but refuses writes (quota full, some private modes): a failed mark must not read as "no sign-in happened".
const useReadOnlyStore = () => {
  store = new Map()
  win.localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: () => { throw new Error('QuotaExceededError') }, removeItem: (key: string) => { store.delete(key) } }
}

await check('C1 (a): a 428 at load in a write-refusing browser, then "Keep browsing as a guest": marker stays unreadable, rule closed', async () => {
  useReadOnlyStore()
  const view = await mount({ getPortalAccountMe: async () => { throw refusal(428, account.CONSENT_RENEWAL_CODE) } })
  assert.equal(latest.consentRenewal, true)
  assert.equal(latest.marker, 'unreadable')
  await act(async () => latest.dismissConsentRenewal())
  assert.equal(latest.consentRenewal, false)
  assert.equal(latest.marker, 'unreadable', 'sticky after the prompt is dismissed')
  assert.equal(allowed(), false, 'translation stays blocked beside the live session')
  // CONTROL (the old way): re-reading the store directly after the refused write says "absent", which opens the rule. The hook must not do this.
  assert.equal(options.readPortalSignedIn(), 'absent', 'control: a bare re-read gives absent')
  assert.equal(portalTranslateAllowed({ sessionReady: true, signedIn: false, accountOpen: false, marker: options.readPortalSignedIn() }), true, 'control: the old evaluation opens the rule')
  await view.unmount()
})

await check('C1 (b): a sign-in whose mark fails leaves the marker unreadable even after a 4xx refusal', async () => {
  useReadOnlyStore()
  const view = await mount({ getPortalAccountMe: async () => ({ account: null }), signinPortalAccount: async () => { throw refusal(401, 'bad_credentials') } })
  assert.equal(latest.marker, 'absent', 'before any write attempt a guest is simply absent')
  assert.equal(allowed(), true)
  let ok = true
  await act(async () => { ok = await latest.signIn({}) })
  assert.equal(ok, false)
  assert.equal(latest.marker, 'unreadable')
  assert.equal(allowed(), false)
  await view.unmount()
})

await check('C1 (c): once sticky, storage / pageshow / visibilitychange / resume re-reads never turn it back to absent', async () => {
  useReadOnlyStore()
  const view = await mount({ getPortalAccountMe: async () => { throw refusal(428, account.CONSENT_RENEWAL_CODE) } })
  assert.equal(latest.marker, 'unreadable')
  await act(async () => { winEvents.dispatchEvent(storageEvent(KEY)) })
  assert.equal(latest.marker, 'unreadable')
  await act(async () => { winEvents.dispatchEvent(storageEvent(null)) })
  assert.equal(latest.marker, 'unreadable')
  await act(async () => { winEvents.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) })
  assert.equal(latest.marker, 'unreadable')
  await act(async () => { docEvents.dispatchEvent(new Event('visibilitychange')) })
  await act(async () => { docEvents.dispatchEvent(new Event('resume')) })
  assert.equal(latest.marker, 'unreadable')
  // A later successful write does not undo it either.
  win.localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) }, removeItem: (key: string) => { store.delete(key) } }
  await act(async () => { winEvents.dispatchEvent(storageEvent(KEY)) })
  assert.equal(latest.marker, 'unreadable', 'sticky for the life of the document')
  await view.unmount()
})

await check('C1 (d): a normal store is unaffected: a guest is absent and the rule is open', async () => {
  useStore()
  const view = await mount({ getPortalAccountMe: async () => ({ account: null }), signinPortalAccount: async () => { throw refusal(401, 'bad_credentials') } })
  assert.equal(latest.marker, 'absent')
  assert.equal(allowed(), true)
  await act(async () => { await latest.signIn({}) })
  assert.equal(latest.marker, 'absent', 'a refused sign-in with a working store is cleared as before')
  assert.equal(allowed(), true)
  await view.unmount()
})

await check('C1 pin: the hook sets marker only through observeMarker, never from a bare readPortalSignedIn()', () => {
  const source = fs.readFileSync(new URL('../src/components/catalog/portalAccount.ts', import.meta.url), 'utf8')
  assert.equal(source.includes('setMarker(readPortalSignedIn('), false, 'setMarker(readPortalSignedIn()) found')
  assert.equal(source.split('setMarker(').length, source.split('setMarker(observeMarker())').length, 'every setMarker call uses observeMarker()')
  assert.ok(source.split('setMarker(observeMarker())').length > 3, 'the hook still refreshes the marker in several places')
  assert.ok(source.includes("markerWriteFailedRef.current ? 'unreadable' : readPortalSignedIn()"), 'the one function that reads')
  assert.equal(source.split('readPortalSignedIn()').length - 1, 2, 'bare reads: absentBefore (not state) and observeMarker; the useState initial passes the function by name')
})

// The marker module is pinned to the 'catalog-account-core' chunk, which sits in the storefront's products closure. If portalAccount.ts imported
// portalLanguageOptions.ts (which lives with the language packs), every shopper would download the packs up front and the budget would break.
await check('the language packs stay out of the products closure: no runtime edge from the account hook to portalLanguageOptions', () => {
  const read = (name: string) => fs.readFileSync(new URL(`../src/components/catalog/${name}`, import.meta.url), 'utf8')
  assert.doesNotMatch(read('portalAccount.ts'), /from\s+['"][^'"]*portalLanguageOptions/, 'portalAccount.ts imports portalLanguageOptions')
  assert.doesNotMatch(read('portalSignedInMarker.ts'), /^\s*import\b/m, 'portalSignedInMarker.ts must have no import statements')
})

assert.deepEqual(failures, [], `signed-in marker:\n  ${failures.join('\n  ')}`)
console.log('PASS signed-in marker: set and compare-and-clear, own-tab state, failed check and 428, listeners reread only')
