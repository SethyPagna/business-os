import { apiFetch, route } from './http.ts'
import { SYNC } from '../constants'

type SystemPayload = Record<string, unknown>

const LONG_SYSTEM_ACTION_TIMEOUT_MS = 10 * 60 * 1000

export function getSystemConfig(): Promise<unknown> {
  return route('system:config', () => apiFetch('GET', '/api/system/config'), () => null)
}

export function getSystemBootstrap(): Promise<unknown> {
  return route('system:bootstrap', () => apiFetch('GET', '/api/system/bootstrap'), () => ({ config: null, debugLog: { entries: [] } }))
}

export function getSystemDebugLog(): Promise<unknown> {
  return route('system:debugLog', () => apiFetch('GET', '/api/system/debug/log'), () => ({ entries: [] }))
}

// A control panel is read fresh, never from the 20 s client cache: a refused flip (409, the epoch moved) reloads the listing and the
// next tap must carry the epoch the server holds now, not the one the cached listing still shows.
export function getReadSwitches(): Promise<unknown> {
  return route('system:readSwitches', () => apiFetch('GET', '/api/runtime/read-switches'), null, { bypassCache: true })
}

export function setReadSwitch(payload: { name: string; state: 'on' | 'off'; expectedEpoch: number }): Promise<unknown> {
  return route('system:readSwitchSet', () => apiFetch('PUT', '/api/runtime/read-switches', payload), null, true)
}

export function getIntegrationDoctor(options: { deep?: boolean; write?: boolean } = {}): Promise<unknown> {
  const deep = Boolean(options.deep || options.write)
  return route(
    'system:integrationDoctor',
    // The deep check writes a probe object to R2, so it is a POST; the plain check stays a read.
    () => (deep
      ? apiFetch('POST', '/api/system/integration-doctor', {}, SYNC.REQUEST_TIMEOUT_MS)
      : apiFetch('GET', '/api/system/integration-doctor', undefined, SYNC.REQUEST_TIMEOUT_MS)),
    undefined,
  )
}

// Both of these were previously called with NO timeout override, silently
// inheriting apiFetch's generic default (SYNC.REQUEST_TIMEOUT_MS, 12s --
// fine for an ordinary read/write, nowhere near enough for a request that
// takes a fresh backup, batch-deletes across many D1 tables, and (for
// mode='all'/factory-reset) synchronously await Promise.all()s a
// DELETE-object call per stored R2 file before it can respond at all. That
// 12s client-side abort firing well before the backend was actually done
// is exactly what produced "shows offline/failed, then a few minutes later
// it's actually finished" -- the fetch got aborted and the UI reported an
// error, but the Worker kept running server-side to completion regardless,
// so the delete really happened, the app just never found out and never
// called refreshAppData(). Given the LONG_SYSTEM_ACTION_TIMEOUT_MS this
// file already uses for other slow one-shot system actions (pick-folder,
// scale-migration, data-path), these two get the same treatment now.
export async function resetData(mode: 'sales' | 'products' | 'all', options: { confirm: string; acknowledged: true; currentPassword: string; includeMovements?: boolean; includeSales?: boolean; includeImages?: boolean }): Promise<unknown> {
  const phrase = { sales: 'RESET SALES', products: 'RESET PRODUCTS', all: 'DELETE ALL DATA' }[mode]
  if (!phrase || options?.confirm !== phrase || options?.acknowledged !== true || !options?.currentPassword) throw new Error('Reset requires the warning acknowledgement, exact confirmation phrase and current password.')
  return route(
    'data:reset',
    () => apiFetch('POST', '/api/system/reset-data', { mode, ...options }, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

// Single-section reset (Customers/Suppliers/Delivery contacts/Audit log --
// see cloudflare/src/routes/system.ts's POST /reset-section). Same long
// timeout as resetData/factoryReset above for the same reason: a fresh
// backup + D1 batch delete can legitimately run past apiFetch's generic
// default before the Worker responds.
export async function resetSection(section: string, confirmation: { confirm: string; acknowledged: true; currentPassword: string }): Promise<unknown> {
  if (confirmation?.acknowledged !== true || !confirmation?.confirm || !confirmation?.currentPassword) throw new Error('Reset requires the warning acknowledgement, the confirmation phrase and the current password.')
  return route(
    'data:resetSection',
    () => apiFetch('POST', '/api/system/reset-section', { section, confirm: confirmation.confirm, acknowledged: true, currentPassword: confirmation.currentPassword }, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

// The Worker enforces the typed phrase and the caller's current password
// itself (routes/system.ts POST /factory-reset); the browser's own checks in
// ResetData.tsx are only the first line.
export async function factoryReset(confirmation: { confirm: string; acknowledged: true; currentPassword: string }): Promise<unknown> {
  if (confirmation?.confirm !== 'FACTORY RESET' || confirmation?.acknowledged !== true || !confirmation?.currentPassword) throw new Error('Factory reset requires the warning acknowledgement, exact confirmation phrase and current password.')
  return route(
    'data:factoryReset',
    () => apiFetch('POST', '/api/system/factory-reset', confirmation, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

// The two old-system-migration finalize steps (IMPORT-MANIFEST.md Step 4d
// "zero live stock" and Step 4e "park historical lots"), which used to be
// hand-typed wrangler SQL -- see cloudflare/src/routes/system.ts's POST
// /finalize-migration. Same long timeout as the resets above: each takes a
// fresh scoped backup before the UPDATE, which can run past apiFetch's
// generic default before the Worker responds.
export async function finalizeMigration(step: 'zero_stock' | 'park_lots', confirmation: { currentPassword: string }): Promise<unknown> {
  if (!confirmation?.currentPassword) throw new Error('Finalizing the migration requires the current password.')
  return route(
    'data:finalizeMigration',
    () => apiFetch('POST', '/api/system/finalize-migration', { step, currentPassword: confirmation.currentPassword }, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

export async function openPath(targetPath: string): Promise<unknown> {
  try {
    return await apiFetch('POST', '/api/system/open-path', { path: targetPath })
  } catch (error) {
    return { success: false, error: (error as { message?: string })?.message || 'Failed to open path' }
  }
}

export async function testSyncServer(url: string): Promise<unknown> {
  try {
    const clean = String(url || '').trim().replace(/\/$/, '')
    const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(6000)
      : undefined
    const res = await fetch(`${clean}/health`, {
      signal: timeoutSignal,
      headers: { 'bypass-tunnel-reminder': 'true' },
    })
    if (!res.ok) return { ok: false, message: `Server returned ${res.status}` }
    const json = await res.json().catch(() => ({}))
    return { ok: true, clients: (json as { clients?: unknown })?.clients ?? null }
  } catch (error) {
    return { ok: false, message: (error as { message?: string })?.message || 'Connection failed' }
  }
}

export async function openFolderDialog(initialPath = ''): Promise<unknown> {
  const result = await route(
    'system:pickFolder',
    () => apiFetch('POST', '/api/system/pick-folder', { initialPath }, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    () => ({ selectedPath: null, cancelled: true }),
  )
  if ((result as { success?: boolean; error?: string } | null)?.success === false) {
    throw new Error((result as { error?: string })?.error || 'Failed to open folder picker')
  }
  return (result as { selectedPath?: string | null } | null)?.selectedPath || null
}

export function getDataPath(): Promise<unknown> {
  return route('system:dataPath', () => apiFetch('GET', '/api/system/data-path'), () => ({}))
}

export function getScaleMigrationStatus(): Promise<unknown> {
  return route('system:scaleMigrationStatus', () => apiFetch('GET', '/api/system/scale-migration/status'), () => ({ item: null }))
}

export function prepareScaleMigration(): Promise<unknown> {
  return route(
    'system:scaleMigrationPrepare',
    () => apiFetch('POST', '/api/system/scale-migration/prepare', {}, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

export function runScaleMigration(payload: SystemPayload = {}): Promise<unknown> {
  return route(
    'system:scaleMigrationRun',
    () => apiFetch('POST', '/api/system/scale-migration/run', payload, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

export async function setDataPath(dir: string): Promise<unknown> {
  return route(
    'system:setDataPath',
    () => apiFetch('POST', '/api/system/data-path', { dataDir: dir }, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

// What a reset is about to delete is read fresh: a sale of the last seconds counts.
export function getResetFigures(): Promise<unknown> {
  return route('data:resetFigures', () => apiFetch('GET', '/api/system/reset-figures'), null, { bypassCache: true })
}

export async function resetDataPath(): Promise<unknown> {
  return route(
    'system:resetDataPath',
    () => apiFetch('DELETE', '/api/system/data-path', undefined, LONG_SYSTEM_ACTION_TIMEOUT_MS),
    null,
    true,
  )
}

export function browseDir(dir: string): Promise<unknown> {
  return route('system:browseDir', () => apiFetch('POST', '/api/system/browse-dir', { dir }), () => ({ dirs: [] }))
}
