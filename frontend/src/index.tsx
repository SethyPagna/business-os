import React, { Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import type { ComponentType } from 'react'
import '@fontsource/noto-sans-khmer/400.css'
import '@fontsource/noto-sans-khmer/500.css'
import '@fontsource/noto-sans-khmer/600.css'
import { isPublicCatalogPath } from './app/pathRouting.ts'
import { getClientIdentity } from './app/clientIdentity.ts'
import './styles/main.css'
import {
  isGuardableStyleSheetError,
  shouldSuppressRuntimeError,
  shouldSuppressSecurityPolicyViolation,
} from './runtime/runtimeErrorClassifier.ts'
import { installNumberInputWheelGuard } from './runtime/numberInputWheelGuard.ts'
import { installHorizontalDragScroll } from './runtime/horizontalDragScroll.ts'
import { installBeforeInstallPromptCapture } from './utils/standaloneNavigation.ts'

// Armed before React mounts: Chromium fires beforeinstallprompt once, possibly
// before the lazy root commits, and an event nobody preventDefault()s is gone.
// Never torn down, so the stored event outlives every mount.
installBeforeInstallPromptCapture()

type GuardedInsertRule = CSSStyleSheet['insertRule'] & { __businessOsGuarded?: boolean }
type GuardedGetter = (() => CSSRuleList) & { __businessOsGuarded?: boolean }
// The build this document was served as. Defined by vite.config.ts, exactly
// as App.tsx and chunkReloadGuard.ts read it.
declare const __FRONTEND_BUILD_HASH__: string | undefined
const FRONTEND_BUILD_HASH = typeof __FRONTEND_BUILD_HASH__ !== 'undefined' ? String(__FRONTEND_BUILD_HASH__ || '') : 'dev'
// The admin root resolves only once the device's stored language pack is in
// memory (bounded; see primeStoredLanguagePack), so its first render is
// already in that language. The pack download itself started in index.html.
const AdminRoot = React.lazy(() => import('./AdminRoot.tsx').then(async (adminRoot) => {
  await adminRoot.primeStoredLanguagePack()
  return adminRoot
})) as ComponentType
const PublicCatalogRoot = React.lazy(() => import('./PublicCatalogRoot.tsx')) as ComponentType
const SERVICE_WORKER_REGISTER_IDLE_TIMEOUT_MS = 5000
const SERVICE_WORKER_REGISTER_FALLBACK_DELAY_MS = 1200
const SERVICE_WORKER_UPDATE_POLL_MS = 15 * 60 * 1000
const SERVICE_WORKER_UPDATE_MIN_GAP_MS = 60 * 1000
const SERVICE_WORKER_UPDATE_TIMEOUT_MS = 30 * 1000
const WAITING_WORKER_VERSION_TIMEOUT_MS = 2000
const FORM_FIELD_ACCESSIBILITY_IDLE_TIMEOUT_MS = 3000
const FORM_FIELD_ACCESSIBILITY_FALLBACK_DELAY_MS = 1200

function scheduleAfterLoadIdle(task: () => void, idleTimeoutMs: number, fallbackDelayMs: number) {
  if (typeof window === 'undefined') return

  const schedule = () => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(task, { timeout: idleTimeoutMs })
      return
    }
    window.setTimeout(task, fallbackDelayMs)
  }

  if (document.readyState === 'complete') {
    schedule()
    return
  }

  window.addEventListener('load', schedule, { once: true })
}

// A shop tab stays open all day and never navigates, so the browser only ever
// refetches sw.js at registration time. Without an explicit re-check the new
// worker never reaches 'install', BUSINESS_OS_APP_UPDATE_AVAILABLE is never
// broadcast, and the "Restart now" bar can never appear -- the till keeps
// running a stale bundle across deploys. Re-check on the cheap signals plus a
// slow interval. This only ASKS the browser to look; the service worker still
// decides whether anything actually changed, and nothing here ever reloads the
// page. Restarting stays exclusively the user's choice through
// restartIntoLatestApp(), which guards unfinished work.
//
// Returns a function that points the watcher at a newer registration: a reset that unregisters the worker (an organisation
// change) is followed by a fresh register() in the same tab, and the listeners below must ask THAT registration, not the dead one.
function watchForNewAppShell(registration: ServiceWorkerRegistration): (next: ServiceWorkerRegistration) => void {
  let current = registration
  if (typeof window === 'undefined') return (next) => { current = next }

  let lastCheckedAt = Date.now()
  // The check still waiting on the browser, compared by identity so a check
  // that timed out and settles late cannot release the one that replaced it.
  let inFlight: symbol | null = null

  const check = (minGapMs = 0) => {
    // A trigger while a check is in flight folds into it -- until that check
    // has waited past the timeout: a sw.js fetch that never settles must not
    // silence every later check in a tab that stays open all day. (The
    // browser folds a repeat into an update it is still running.)
    if (inFlight && Date.now() - lastCheckedAt < SERVICE_WORKER_UPDATE_TIMEOUT_MS) return
    // An offline till would only burn a failing fetch every tick.
    if (navigator.onLine === false) return
    if (minGapMs > 0 && Date.now() - lastCheckedAt < minGapMs) return
    lastCheckedAt = Date.now()
    const self = Symbol('update-check')
    inFlight = self
    // Called inside the executor so an update() that throws is a rejection.
    new Promise((resolve) => { resolve(current.update?.()) })
      .catch(() => {})
      .finally(() => { if (inFlight === self) inFlight = null })
  }

  window.setInterval(() => {
    // A hidden tab can wait until someone looks at it again.
    if (document.visibilityState === 'hidden') return
    check()
  }, SERVICE_WORKER_UPDATE_POLL_MS)

  // Returning to the tab is the moment the bar is worth showing. The minimum
  // gap keeps rapid tab-switching from hammering the network.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    check(SERVICE_WORKER_UPDATE_MIN_GAP_MS)
  })

  // The same return, as the other signals report it: clicking back into a
  // till window left visible beside another app fires focus but no
  // visibilitychange, and a page restored from the back/forward cache may
  // report only pageshow. Same gap, so one return seen by every signal is one
  // request.
  window.addEventListener('focus', () => { check(SERVICE_WORKER_UPDATE_MIN_GAP_MS) })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) check(SERVICE_WORKER_UPDATE_MIN_GAP_MS)
  })

  // Reconnecting is the other moment a deploy missed while offline becomes
  // reachable.
  window.addEventListener('online', () => { check(SERVICE_WORKER_UPDATE_MIN_GAP_MS) })

  // The app's own reconnect signal: websocket.ts dispatches it when the live
  // socket re-opens after a drop, http.ts when a failed health probe
  // recovers. A deploy restarts the Durable Object behind that socket, so this
  // is how an open till hears about a new build within seconds instead of on
  // the next poll. No minimum gap on purpose: a check made seconds earlier
  // saw the old sw.js. The socket's reconnect backoff bounds how often this
  // fires, and `inFlight` folds the two emitters of one reconnect into one.
  window.addEventListener('sync:reconnected', () => { check() })

  // The Worker names the frontend build it serves in X-BOS-Build on every /api response (api/serverSignals.ts). A build that is not
  // the one this tab runs is the signal a deploy happened, and it reaches a till that never reconnects its socket (Durable Objects
  // keep hibernating sockets across a deploy) within one API round trip. It only asks for the check: the worker's own byte
  // comparison still decides whether the bar appears, and nothing here reloads. serverSignals fires it once per new build value.
  window.addEventListener('sync:server-build', () => { check() })

  return (next) => { current = next }
}

// Asks a specific worker which build it is. Resolves to an empty string if it
// does not answer in time -- a worker older than the reply handler, or one the
// browser has already discarded.
function requestWorkerVersion(worker: ServiceWorker): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    const channel = new MessageChannel()
    const finish = (version: string) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      channel.port1.close()
      resolve(version)
    }
    channel.port1.onmessage = (event) => finish(String(event.data?.version || ''))
    const timer = window.setTimeout(() => finish(''), WAITING_WORKER_VERSION_TIMEOUT_MS)
    try {
      worker.postMessage({ type: 'BUSINESS_OS_APP_VERSION_REQUEST' }, [channel.port2])
    } catch (_) {
      finish('')
    }
  })
}

// A worker that installed during an EARLIER session and is still parked in
// 'waiting' never announces itself again: BUSINESS_OS_APP_UPDATE_AVAILABLE is
// broadcast from 'install' and 'activate' only. Reopening an installed iOS app
// is exactly that case -- the new shell is already waiting, the page boots the
// old bundle from cache, and nothing ever offers the user the update. Re-raise
// the same event the page listens for, once, at registration time.
//
// The BUILD HASHES are compared first, never just "something is waiting": a
// re-registration can park the build this page is already running, and a
// standing "New version ready" bar that a restart cannot clear is worse than
// no bar at all. An unanswered probe is treated the same way -- silence is
// recoverable on watchForNewAppShell's next re-check, a wrong "restart now"
// in the middle of a sale is not.
async function announceWaitingAppShell(registration: ServiceWorkerRegistration) {
  const waiting = registration.waiting
  if (typeof window === 'undefined' || !waiting) return
  const version = await requestWorkerVersion(waiting)
  const waitingHash = version.replace(/^business-os-app-shell-/, '')
  if (!waitingHash || waitingHash === FRONTEND_BUILD_HASH) return
  window.dispatchEvent(new CustomEvent('sync:app-update-available', {
    detail: { reason: 'waiting_worker', message: 'New version ready', version, ts: Date.now() },
  }))
}

function registerOfflineAppShell() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return

  let pointWatcherAt: ((next: ServiceWorkerRegistration) => void) | null = null
  const register = async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
      registration.update?.().catch(() => {})
      void announceWaitingAppShell(registration).catch(() => {})
      if (pointWatcherAt) pointWatcherAt(registration)
      else pointWatcherAt = watchForNewAppShell(registration)
    } catch (_) {}
  }

  // A reset that unregistered the worker (platform/runtime/clientRuntime.ts) leaves this tab with a dead registration and, until
  // it is reloaded, no way to hear about the next build. Register again right away; the watcher is re-pointed, not duplicated.
  window.addEventListener('sync:service-worker-reset', () => { register().catch(() => {}) })

  scheduleAfterLoadIdle(
    () => { register().catch(() => {}) },
    SERVICE_WORKER_REGISTER_IDLE_TIMEOUT_MS,
    SERVICE_WORKER_REGISTER_FALLBACK_DELAY_MS,
  )
}

function installFormFieldAccessibility() {
  if (typeof document === 'undefined') return

  let generatedFieldCount = 0
  const fieldSelector = 'input, select, textarea'
  const escapeSelectorValue = (value: string) => {
    if (typeof window.CSS?.escape === 'function') return window.CSS.escape(value)
    return String(value).replace(/["\\]/g, '\\$&')
  }

  const wireField = (field: Element) => {
    if (!(field instanceof HTMLElement)) return
    if (!field.matches(fieldSelector)) return
    if (!field.id) {
      generatedFieldCount += 1
      field.id = `bo-field-${generatedFieldCount}`
    }
    if (!field.getAttribute('name')) {
      field.setAttribute('name', field.id.replace(/-/g, '_'))
    }
    if (field.closest('label')) return
    const existingLabel = document.querySelector(`label[for="${escapeSelectorValue(field.id)}"]`)
    if (existingLabel) return

    const parent = field.parentElement
    if (!parent) return
    const siblingLabel = parent.querySelector('label:not([for])')
    if (!siblingLabel) return
    if (siblingLabel.querySelector(fieldSelector)) return
    siblingLabel.setAttribute('for', field.id)
  }

  const scan = (root: Document | Element | Node | null) => {
    if (!root) return
    if (root instanceof HTMLElement && root.matches(fieldSelector)) {
      wireField(root)
      return
    }
    if (!(root instanceof Document || root instanceof Element)) return
    root.querySelectorAll(fieldSelector).forEach(wireField)
  }

  scan(document)

  const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return
        scan(node)
      })
    })
  })

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true })
    return
  }

  window.addEventListener('DOMContentLoaded', () => {
    if (!document.body) return
    scan(document)
    observer.observe(document.body, { childList: true, subtree: true })
  }, { once: true })
}

// Armed synchronously, before first paint -- a wheel over a focused number
// input can silently change its value from the moment a user can scroll,
// so this cannot wait for the idle callback `scheduleFormFieldAccessibility`
// below uses for its cosmetic pass.
if (typeof document !== 'undefined') {
  installNumberInputWheelGuard()
}

// Mouse drag for every hidden-scrollbar chip/name scroller (.detail-scroll-text,
// .scroll-x-clean). Their bars are invisible (owner, 25 Sep 2026), so without
// this a plain mouse could not reach the overflow at all.
if (typeof window !== 'undefined') {
  installHorizontalDragScroll()
}

// Keep known browser-extension and CSS-injection noise away from React startup.
if (typeof window !== 'undefined') {
  const sheetPrototype = window.CSSStyleSheet?.prototype
  const nativeInsertRule = sheetPrototype?.insertRule as GuardedInsertRule | undefined
  if (typeof nativeInsertRule === 'function' && !nativeInsertRule.__businessOsGuarded) {
    const safeInsertRule = function safeInsertRule(this: CSSStyleSheet, rule: string, index?: number) {
      try {
        return nativeInsertRule.call(this, rule, index)
      } catch (error) {
        if (isGuardableStyleSheetError(error)) return -1
        throw error
      }
    }
    safeInsertRule.__businessOsGuarded = true
    sheetPrototype.insertRule = safeInsertRule
  }

  const cssRulesDescriptor = sheetPrototype
    ? Object.getOwnPropertyDescriptor(sheetPrototype, 'cssRules')
    : null
  const descriptorGetter = cssRulesDescriptor?.get as GuardedGetter | undefined
  if (descriptorGetter && !descriptorGetter.__businessOsGuarded) {
    const nativeCssRulesGetter = descriptorGetter
    const safeCssRulesGetter = function safeCssRulesGetter(this: CSSStyleSheet) {
      try {
        return nativeCssRulesGetter.call(this) || []
      } catch (error) {
        if (isGuardableStyleSheetError(error)) return []
        throw error
      }
    }
    safeCssRulesGetter.__businessOsGuarded = true
    Object.defineProperty(sheetPrototype, 'cssRules', {
      configurable: true,
      enumerable: Boolean(cssRulesDescriptor?.enumerable),
      get: safeCssRulesGetter,
    })
  }

  const stopKnownStartupNoise = (event: Event, value: unknown) => {
    const errorEvent = event as ErrorEvent
    const target = event.target as (EventTarget & { src?: string; href?: string }) | null
    const filename = String(errorEvent.filename || '')
    const source = String(target?.src || target?.href || '')
    const error = value && typeof value === 'object' ? value : null
    const message = String(error && 'message' in error ? error.message : value || '')
    const stack = String(error && 'stack' in error ? error.stack : '')
    const baseOrigin = window.location?.origin || ''
    if (!shouldSuppressRuntimeError({ message, error, filename: filename || source, stack, baseOrigin })) return false
    event.preventDefault()
    event.stopImmediatePropagation()
    return true
  }

  window.addEventListener('unhandledrejection', (event) => {
    stopKnownStartupNoise(event, event?.reason)
  }, true)

  window.addEventListener('error', (event) => {
    stopKnownStartupNoise(event, event?.error || event?.message)
  }, true)

  window.addEventListener('securitypolicyviolation', (event) => {
    if (!shouldSuppressSecurityPolicyViolation({
      violatedDirective: event?.violatedDirective,
      blockedURI: event?.blockedURI,
      sourceFile: event?.sourceFile,
      sample: event?.sample,
      baseOrigin: window.location?.origin || '',
    })) return
    event.stopImmediatePropagation()
  }, true)
}

function scheduleFormFieldAccessibility() {
  if (typeof window === 'undefined') return
  scheduleAfterLoadIdle(
    installFormFieldAccessibility,
    FORM_FIELD_ACCESSIBILITY_IDLE_TIMEOUT_MS,
    FORM_FIELD_ACCESSIBILITY_FALLBACK_DELAY_MS,
  )
}

const publicCatalogMode = typeof window !== 'undefined'
  ? isPublicCatalogPath(window.location.pathname)
  : false

function InitialShellFallback({ publicMode }: { publicMode: boolean }) {
  return (
    <div className="business-os-initial-shell" role="status" aria-live="polite">
      <div className="business-os-initial-panel">
        <div className="business-os-initial-spinner" aria-hidden="true" />
        <div className="business-os-initial-brand">
          <h1 className="business-os-initial-title">{publicMode ? getClientIdentity().shopName : getClientIdentity().adminTitle}</h1>
          <p className="business-os-initial-copy">
            {publicMode ? 'Opening catalog' : 'Opening workspace'}
          </p>
        </div>
      </div>
    </div>
  )
}

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Missing root element')
const RootComponent = publicCatalogMode ? PublicCatalogRoot : AdminRoot

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <Suspense fallback={<InitialShellFallback publicMode={publicCatalogMode} />}>
      <RootComponent />
    </Suspense>
  </React.StrictMode>
)

registerOfflineAppShell()
scheduleFormFieldAccessibility()
