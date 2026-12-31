// Mounts the real ReportsHub in the memory DOM for the report list, report window and wide layout tests.
import fs from 'node:fs'
import { createHarness, propsOf, type Harness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import type { ReportPermissions } from '../src/components/sales/reports/reportModel.ts'

export const packs = Object.fromEntries(['en', 'km'].map((l) => [l, JSON.parse(fs.readFileSync(new URL(`../src/lang/${l}.json`, import.meta.url), 'utf8')) as Record<string, string>]))

export interface Account {
  name: string
  perms: ReportPermissions
  canExport: boolean
  branches: number
}

const all: ReportPermissions = { sales: true, returns: true, fees: true, shift: true }
export const ACCOUNTS: Account[] = [
  { name: 'admin', perms: all, canExport: true, branches: 2 },
  { name: 'view only', perms: { ...all, shift: false }, canExport: false, branches: 2 },
  { name: 'export off', perms: all, canExport: false, branches: 2 },
  { name: 'sales only, cost hidden', perms: { sales: true, returns: false, fees: false, shift: false }, canExport: true, branches: 2 },
  { name: 'one branch', perms: all, canExport: true, branches: 1 },
]

export function appFor(account: Account, language = 'en') {
  const words = packs[language]
  return {
    t: (key: string) => words[key] || key,
    language,
    exchangeRate: 4000,
    fmtUSD: (value: unknown) => `$${Number(value || 0).toFixed(2)}`,
    fmtKHR: (value: unknown) => `${Number(value || 0).toFixed(0)}៛`,
    khrToUsd: (value: unknown) => Number(value || 0) / 4000,
    usdToKhr: (value: unknown) => Number(value || 0) * 4000,
    getPermissionTier: (key: string) => (key === 'sales' || key === 'pos') && account.perms.shift ? 'full' : 'view',
    can: (section: string, action: string) => action === 'export' ? account.canExport : !!account.perms[section as 'sales' | 'returns' | 'fees'],
    settings: {},
    user: { id: 1 },
  }
}

export function doublesFor(account: Account, calls: string[]) {
  const record = <T>(name: string, value: T) => async () => { calls.push(name); return value }
  const page = { rows: [], has_more: false, snapshot_max_id: 1 }
  return {
    'api/reportsTransport.ts': {
      getReportOverview: record('overview', {
        sales: { totals: {}, previous: null, payment_methods: [], couriers: [] },
        returns: { totals: { count: 0, refund_usd: 0 }, previous: null, by_reason: [] },
        expenses: { totals: { count: 0, amount_usd: 0, amount_khr: 0 }, previous: null, by_type: [] },
      }),
      getReportPeriods: record('periods', { rows: [] }),
      getReportGrouped: record('grouped', { rows: [{ product_id: 1, product_name: 'Soap', sale_count: 1, qty: 1, line_sales_usd: 2 }] }),
      getBusinessSummarySalesPage: record('sales', page),
      getBusinessSummaryReturnsPage: record('returnsPage', page),
      getBusinessSummaryExpensesPage: record('expensesPage', page),
    },
    'api/returnsReadTransport.ts': { getReturnsReport: record('returns', { days: [] }) },
    'api/feesTransport.ts': { getFeesReport: record('fees', { days: [] }) },
    'api/shiftTransport.ts': { listShifts: record('shifts', { shifts: [], total: 0, page: 1 }), fetchShiftHistory: record('shift', { shift: null }) },
    'api/branchTransport.ts': { getBranches: record('branches', Array.from({ length: account.branches }, (_, i) => ({ id: i + 1, name: `Branch ${i + 1}`, is_active: 1 }))) },
  }
}

/** One harness (and so one module instance) with a window of `width` pixels. */
export async function openReports(account: Account, width: number, options: { language?: string; localStorage?: Record<string, string>; mutateSource?: (key: string, code: string) => string } = {}) {
  const harness: Harness = await createHarness({ localStorage: options.localStorage, mutateSource: options.mutateSource })
  const storage = window.localStorage
  storage.clear()
  for (const [key, value] of Object.entries(options.localStorage ?? {})) storage.setItem(key, value)
  const target = window as unknown as { innerWidth: number; matchMedia: (query: string) => unknown }
  let current = width
  const listeners = new Set<() => void>()
  target.innerWidth = current
  target.matchMedia = (query: string) => {
    const min = query.match(/min-width:\s*(\d+)px/)
    const max = query.match(/max-width:\s*(\d+)px/)
    return {
      get matches() { return (!min || current >= Number(min[1])) && (!max || current <= Number(max[1])) && !!(min || max) },
      media: query,
      addEventListener(_type: string, listener: () => void) { listeners.add(listener) },
      removeEventListener(_type: string, listener: () => void) { listeners.delete(listener) },
      addListener(listener: () => void) { listeners.add(listener) },
      removeListener(listener: () => void) { listeners.delete(listener) },
    }
  }
  const calls: string[] = []
  const surface: MountedSurface = await harness.mount({ component: 'components/sales/ReportsHub.tsx', app: appFor(account, options.language), doubles: doublesFor(account, calls) })
  const resize = async (next: number) => {
    current = next
    target.innerWidth = next
    for (const listener of [...listeners]) listener()
    await surface.settle()
  }
  return { harness, surface, calls, resize }
}

export const inside = (node: MemoryNode, predicate: (parent: MemoryNode) => boolean): boolean => {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) if (parent.nodeType === 1 && predicate(parent)) return true
  return false
}
export const isDialog = (node: MemoryNode): boolean => propsOf(node).role === 'dialog'
export const listItems = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => node.tagName === 'BUTTON' && inside(node, (parent) => parent.hasAttribute('data-reports-list')) && !inside(node, (parent) => parent.hasAttribute('data-rail-more')))
export const nameOf = (node: MemoryNode): string => node.textContent.trim()
/** The title of the report on top: the window's when one is open, else the page's. */
export function reportTitle(surface: MountedSurface): string {
  const dialog = surface.findAll((node) => node.tagName === 'H3' && inside(node, isDialog))
  if (dialog.length) return nameOf(dialog[0])
  return nameOf(surface.find((node) => node.tagName === 'H2', 'a report title'))
}
export const closeButtons = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Close' && inside(node, isDialog))
