// A signed-in customer's cart and saved list are stored on the account, and a save replaces the whole stored list. So a list
// this page could not read must never be saved over: the customer would lose it. This runs the real usePortalAccount with the
// real cart and saved-list hooks against a fake Worker that stores what it is sent.
//
// Run: node tests/portalAccountListsKept.test.ts
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { usePortalAccount } from '../src/components/catalog/portalAccount.ts'
import { usePortalBucket, usePortalWishlist } from '../src/components/catalog/portalBucket.ts'

let passed = 0
const failures: string[] = []
const check = async (name: string, run: () => Promise<void>) => {
  try { await run(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split('\n')[0]}`) }
}

class MemoryNode {
  nodeType: number; nodeName: string; tagName: string; ownerDocument: unknown
  namespaceURI = 'http://www.w3.org/1999/xhtml'; parentNode: MemoryNode | null = null
  childNodes: MemoryNode[] = []; style = {}; nodeValue = ''
  constructor(type: number, name: string, owner: unknown) { this.nodeType = type; this.nodeName = name; this.tagName = name; this.ownerDocument = owner }
  appendChild(child: MemoryNode) { child.parentNode = this; this.childNodes.push(child); return child }
  insertBefore(child: MemoryNode, before: MemoryNode) { child.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(before), 0, child); return child }
  removeChild(child: MemoryNode) { this.childNodes.splice(this.childNodes.indexOf(child), 1); child.parentNode = null; return child }
  addEventListener() {} removeEventListener() {} setAttribute() {} removeAttribute() {}
  get firstChild() { return this.childNodes[0] || null }
  set textContent(_text: string) { this.childNodes = [] }
}
const node = (name: string) => new MemoryNode(1, name.toUpperCase(), doc)
const doc: Record<string, unknown> = { nodeType: 9, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
Object.assign(doc, { createElement: node, createElementNS: (_ns: string, name: string) => node(name), createTextNode: () => new MemoryNode(3, '#text', doc), documentElement: node('html'), body: node('body') })
doc.activeElement = doc.body
const stored = new Map<string, string>()
const win: Record<string, unknown> = {
  document: doc, HTMLElement: MemoryNode, HTMLIFrameElement: class {}, location: { pathname: '/', hash: '', search: '' }, addEventListener() {}, removeEventListener() {},
  localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) } },
}
doc.defaultView = win
Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true })

type Item = { id: number; name: string; qty?: number }
type Page = { account: ReturnType<typeof usePortalAccount>; bucket: ReturnType<typeof usePortalBucket>; wishlist: ReturnType<typeof usePortalWishlist> }
const ids = (items: ReadonlyArray<{ id: string | number }>) => items.map((item) => Number(item.id)).sort((a, b) => a - b)
const SAVE_WAIT_MS = 700

// The Worker's side: a PUT replaces the stored list, as routes/portal.ts does. `cartReads` / `savedReads` say how each read ends, in order; after the last one reads work.
function worker(options: { cart: Item[]; saved: Item[]; cartReads?: unknown[]; savedReads?: unknown[] }) {
  const server = { cart: options.cart as unknown[], saved: options.saved as unknown[], cartSaves: 0, savedSaves: 0, cartReads: 0 }
  const answer = async (planned: unknown[] | undefined, list: unknown[]) => {
    const next = planned?.length ? planned.shift() : 'ok'
    if (next instanceof Promise) await next
    if (next instanceof Error) throw next
    return next === 'no-list' ? { ok: true } : { items: list }
  }
  const profile = { account: { membershipId: 'W-1', name: 'Sok', email: null } }
  return Object.assign(server, {
    api: {
      getPortalAccountMe: async () => profile,
      signoutPortalAccount: async () => ({ ok: true }),
      getPortalCart: () => { server.cartReads += 1; return answer(options.cartReads, server.cart) },
      getPortalWishlist: () => answer(options.savedReads, server.saved),
      savePortalCart: async (items: unknown[]) => { server.cartSaves += 1; server.cart = items },
      savePortalWishlist: async (items: unknown[]) => { server.savedSaves += 1; server.saved = items },
    },
  })
}

async function open(api: Record<string, unknown>) {
  stored.clear()
  win.api = api
  const page = {} as Page
  function Probe() {
    page.bucket = usePortalBucket()
    page.wishlist = usePortalWishlist()
    page.account = usePortalAccount(page.bucket, page.wishlist, (_key: string, fallback?: string) => fallback ?? '')
    return null
  }
  const root = createRoot(node('div') as unknown as Element)
  await act(async () => root.render(React.createElement(Probe)))
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS)) })
  return { page, settle, close: () => act(async () => root.unmount()) }
}
const down = () => Object.assign(new Error('The network failed.'), { status: 503 })

await check('control: with both reads working, the stored lists arrive and a new product is saved beside them', async () => {
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 2 }], saved: [{ id: 5, name: 'Soap' }] })
  const { page, settle, close } = await open(server.api)
  await act(async () => page.bucket.add({ id: 9, name: 'Cream' }))
  await settle()
  assert.deepEqual(ids(server.cart as Item[]), [1, 9])
  assert.deepEqual(ids(server.saved as Item[]), [5])
  await close()
})

await check('a cart that could not be read is never saved over: the next change reads it again and keeps both', async () => {
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 2 }, { id: 2, name: 'Serum', qty: 1 }], saved: [], cartReads: [down()] })
  const { page, settle, close } = await open(server.api)
  assert.deepEqual(ids(server.cart as Item[]), [1, 2], 'the failed read itself saves nothing')
  await act(async () => page.bucket.add({ id: 9, name: 'Cream' }))
  await settle()
  assert.deepEqual(ids(server.cart as Item[]), [1, 2, 9])
  assert.deepEqual(ids(page.bucket.items), [1, 2, 9], 'the customer sees the stored products again')
  await close()
})

await check('while every read fails, nothing is saved, and the new product stays in this browser', async () => {
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 2 }], saved: [], cartReads: [down(), down(), down(), down()] })
  const { page, settle, close } = await open(server.api)
  await act(async () => page.bucket.add({ id: 9, name: 'Cream' }))
  await settle()
  assert.equal(server.cartSaves, 0)
  assert.deepEqual(ids(server.cart as Item[]), [1])
  assert.deepEqual(ids(page.bucket.items), [9])
  await close()
})

await check('an answer without a list counts as a failed read, not as an empty cart', async () => {
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 2 }], saved: [], cartReads: ['no-list'] })
  const { page, settle, close } = await open(server.api)
  await act(async () => page.bucket.add({ id: 9, name: 'Cream' }))
  await settle()
  assert.deepEqual(ids(server.cart as Item[]), [1, 9])
  await close()
})

await check('the saved list follows the same rule, and one failed list does not hold up the other', async () => {
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 1 }], saved: [{ id: 5, name: 'Soap' }, { id: 6, name: 'Mask' }], savedReads: [down()] })
  const { page, settle, close } = await open(server.api)
  assert.deepEqual(ids(page.bucket.items), [1], 'the cart that was read is there')
  await act(async () => page.wishlist.toggle({ id: 9, name: 'Cream' }))
  await settle()
  assert.deepEqual(ids(server.saved as Item[]), [5, 6, 9])
  await close()
})

await check('a slow read is not asked twice, and a change made meanwhile is kept', async () => {
  let finish!: () => void
  const slow = new Promise<void>((resolve) => { finish = resolve })
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 1 }], saved: [], cartReads: [slow] })
  const { page, settle, close } = await open(server.api)
  await act(async () => page.bucket.add({ id: 9, name: 'Cream' }))
  await settle()
  assert.equal(server.cartReads, 1)
  assert.equal(server.cartSaves, 0, 'nothing is saved before the stored cart is known')
  await act(async () => finish())
  await settle()
  assert.deepEqual(ids(server.cart as Item[]), [1, 9])
  await close()
})

await check('a read that ends after sign-out changes neither the browser list nor the account', async () => {
  let finish!: () => void
  const slow = new Promise<void>((resolve) => { finish = resolve })
  const server = worker({ cart: [{ id: 1, name: 'Lotion', qty: 1 }], saved: [], cartReads: [slow] })
  const { page, settle, close } = await open(server.api)
  await act(async () => { await page.account.signOut() })
  await act(async () => finish())
  await settle()
  assert.deepEqual(ids(page.bucket.items), [], 'the next person on this browser does not get the cart')
  assert.equal(server.cartSaves, 0)
  await close()
})

if (failures.length) { console.log(`\n${failures.length} FAILED`); process.exit(1) }
console.log(`\n${passed} check(s) passed.`)
