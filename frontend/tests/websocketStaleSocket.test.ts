// F2: AppContext now learns the socket state only from websocket.ts's
// sync:status events (it used to poll isWSConnected() every 3 s, which hid
// this). A browser delivers a socket's close event asynchronously, so when
// resumeWS() replaces a stale socket, the old socket's close arrives after
// the new one is open. Before F2 that late close announced "disconnected",
// nulled the live socket and cleared its ping timer.
import assert from 'node:assert/strict'

type Listener = (event: { type: string; detail?: unknown }) => void
const listeners = new Map<string, Set<Listener>>()
const statuses: boolean[] = []
let reconnects = 0
let now = 10_000_000
const timers: Array<{ id: number; callback: () => void }> = []
let nextId = 1

const originalDateNow = Date.now
const originalSetTimeout = globalThis.setTimeout
const originalClearTimeout = globalThis.clearTimeout
const originalSetInterval = globalThis.setInterval
const originalClearInterval = globalThis.clearInterval
Date.now = () => now
globalThis.setTimeout = ((callback: () => void) => { const id = nextId++; timers.push({ id, callback }); return id }) as unknown as typeof setTimeout
globalThis.clearTimeout = ((id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) }) as typeof clearTimeout
const liveIntervals = new Set<number>()
globalThis.setInterval = (() => { const id = nextId++; liveIntervals.add(id); return id }) as unknown as typeof setInterval
globalThis.clearInterval = ((id: number) => { liveIntervals.delete(id) }) as typeof clearInterval

Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    sessionStorage: { getItem: () => '{"id":1}' },
    localStorage: { getItem: () => null },
    location: { hostname: 'admin.example.test' },
    addEventListener(type: string, listener: Listener) {
      const group = listeners.get(type) || new Set()
      group.add(listener)
      listeners.set(type, group)
    },
    dispatchEvent(event: { type: string; detail?: { connected?: boolean } }) {
      if (event.type === 'sync:status') statuses.push(event.detail?.connected === true)
      if (event.type === 'sync:reconnected') reconnects += 1
      for (const listener of listeners.get(event.type) || []) listener(event)
      return true
    },
  },
})
Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: 'visible' } })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } })
Object.defineProperty(globalThis, 'CustomEvent', {
  configurable: true,
  value: class CustomEvent {
    type: string
    detail: unknown
    constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail }
  },
})

// Closes like a browser: the close event is queued, not delivered inside close().
class AsyncCloseWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: AsyncCloseWebSocket[] = []
  readyState = AsyncCloseWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  pendingClose: { code: number; reason: string } | null = null
  sent: string[] = []
  readonly url: string
  constructor(url: string) { this.url = url; AsyncCloseWebSocket.instances.push(this) }
  send(data: string): void { this.sent.push(data) }
  open(): void { this.readyState = AsyncCloseWebSocket.OPEN; this.onopen?.() }
  close(code = 1000, reason = ''): void {
    if (this.readyState === AsyncCloseWebSocket.CLOSED) return
    this.readyState = AsyncCloseWebSocket.CLOSING
    this.pendingClose = { code, reason }
  }
  deliverClose(code?: number): void {
    const event = code ? { code, reason: '' } : this.pendingClose || { code: 1006, reason: '' }
    this.readyState = AsyncCloseWebSocket.CLOSED
    this.pendingClose = null
    this.onclose?.(event)
  }
}
Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: AsyncCloseWebSocket })

try {
  const { setSyncServerUrl } = await import('../src/api/httpState.ts')
  const { connectWS, disconnectWS, isWSConnected, resumeWS } = await import('../src/api/websocket.ts')
  setSyncServerUrl('https://admin.example.test')

  // A page that starts in the background does not connect, and a change made meanwhile is told to nobody. "Not connected" is said once, so the
  // connection that opens when the page is shown counts as a return and the settings are asked again (onStatus in AppContext.tsx).
  const page = document as unknown as { visibilityState: string }
  page.visibilityState = 'hidden'
  connectWS(); connectWS()
  assert.deepEqual([statuses, AsyncCloseWebSocket.instances.length], [[false], 0])
  page.visibilityState = 'visible'

  connectWS()
  const first = AsyncCloseWebSocket.instances[0]
  first.open()
  assert.equal(isWSConnected(), true)

  // The socket went quiet (e.g. a suspended phone): resume replaces it.
  now += 60_000
  resumeWS()
  assert.equal(AsyncCloseWebSocket.instances.length, 2, 'resume must open a replacement socket')
  const second = AsyncCloseWebSocket.instances[1]
  second.open()
  assert.equal(statuses.at(-1), true)

  // Only now does the browser deliver the stale socket's close.
  first.deliverClose()
  assert.equal(isWSConnected(), true, 'a replaced socket closing late must not detach the live socket')
  assert.equal(statuses.at(-1), true, 'a replaced socket closing late must not announce "disconnected"')

  // A disconnect followed at once by a new connection: the intentional close
  // belongs to the old socket and must not swallow the new socket's real drop.
  disconnectWS()
  connectWS()
  const third = AsyncCloseWebSocket.instances[2]
  third.open()
  second.deliverClose()
  assert.equal(isWSConnected(), true)
  const timersBefore = timers.length
  third.deliverClose(1006)
  assert.equal(statuses.at(-1), false, 'the live socket dropping is announced')
  assert.ok(timers.length > timersBefore, 'the live socket dropping must schedule a reconnect')

  // A deploy restarts the hub, so an open till sees exactly this drop. The
  // reopen must announce sync:reconnected: index.tsx's one update checker
  // listens for it, which is how a tab open all day finds the new build.
  const reconnect = timers.at(-1)
  assert.ok(reconnect, 'a reconnect timer is pending')
  timers.splice(timers.indexOf(reconnect), 1)
  const reconnectsBefore = reconnects
  reconnect.callback()
  assert.equal(AsyncCloseWebSocket.instances.length, 4, 'the scheduled reconnect opens a new socket')
  AsyncCloseWebSocket.instances[3].open()
  assert.equal(isWSConnected(), true)
  assert.equal(reconnects - reconnectsBefore, 1, 'reopening after a drop must announce sync:reconnected once')

  disconnectWS()

  // A till phone resumes offline with a socket that went quiet while it was
  // suspended. resumeWS() drops that socket but cannot open a replacement, and
  // the socket's late close is ignored like any replaced socket's, so the drop
  // must be announced where it happens. Otherwise the Sidebar dot, the Server
  // page retry buttons and http.ts's health cadence all keep "connected".
  const browser = navigator as { onLine: boolean }
  connectWS()
  const quiet = AsyncCloseWebSocket.instances.at(-1)!
  quiet.open()
  const liveStatusCount = statuses.length
  resumeWS()
  assert.equal(AsyncCloseWebSocket.instances.at(-1), quiet, 'resume keeps a socket that is still answering')
  assert.equal(statuses.length, liveStatusCount, 'resume with a live socket announces nothing')

  now += 60_000
  browser.onLine = false
  resumeWS()
  assert.equal(AsyncCloseWebSocket.instances.at(-1), quiet, 'offline: no replacement socket is opened')
  assert.equal(isWSConnected(), false)
  assert.equal(statuses.at(-1), false, 'dropping a stale socket with no replacement announces "disconnected"')
  assert.equal(liveIntervals.size, 0, 'the dropped socket stops its ping timer')
  quiet.deliverClose()
  assert.equal(statuses.at(-1), false, 'the late close of the dropped socket leaves "disconnected" in place')
  const offlineStatusCount = statuses.length
  resumeWS()
  assert.equal(statuses.length, offlineStatusCount, 'further offline resumes (focus, visibility) announce the drop only once')

  browser.onLine = true
  resumeWS()
  const back = AsyncCloseWebSocket.instances.at(-1)!
  assert.notEqual(back, quiet, 'back online: resume opens a socket')
  back.open()
  assert.equal(statuses.at(-1), true)
  assert.equal(liveIntervals.size, 1, 'exactly one ping timer, the live socket\'s')

  disconnectWS()
  console.log('websocket stale socket tests passed')
} finally {
  Date.now = originalDateNow
  globalThis.setTimeout = originalSetTimeout
  globalThis.clearTimeout = originalClearTimeout
  globalThis.setInterval = originalSetInterval
  globalThis.clearInterval = originalClearInterval
}
