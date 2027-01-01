// "Export movements" saves every movement of the chosen dates, also when the dates are the page's own.
import assert from 'node:assert/strict'
import { createHarness, propsOf, MemoryNode } from './mountedComponentHarness.ts'

MemoryNode.prototype.getClientRects = function (): unknown[] { return (this as MemoryNode).isConnected ? [{}] : [] }
const USER = { id: 1, organization_id: 1, name: 'Owner', role_code: 'admin', permissions: { all: true }, role_permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) }, observe: ['utils/xlsxExport.ts'] })
;(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => {
  const url = new URL(String((input as { url?: string })?.url ?? input), 'http://localhost')
  const body = url.pathname === '/api/inventory/movements' ? answer(Object.fromEntries(url.searchParams)) : []
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

const movement = (id: number) => ({
  id, product_id: id, product_name: `Soap ${id}`, movement_type: 'adjustment', quantity: 1, branch_id: 1, branch_name: 'Shop', user_id: 1, user_name: 'A', reason: `count ${id}`,
  total_cost_usd: 1, total_cost_khr: 4100, reference_id: null, created_at: new Date(Date.parse('2026-12-01T00:00:00Z') + id * 3600e3).toISOString(),
})
const all = Array.from({ length: 1200 }, (_, index) => movement(index + 1))
const asked: Array<Record<string, unknown>> = []
const answer = (query: Record<string, unknown>) => {
  asked.push(query)
  const size = Number(query.pageSize || 100)
  if (query.afterId !== undefined) return { items: all.filter((row) => row.id > Number(query.afterId)).slice(0, size), total: Number(query.afterId) === 0 ? all.length : null }
  const newest = [...all].reverse()
  return { items: newest.slice((Number(query.page || 1) - 1) * size, Number(query.page || 1) * size), total: all.length }
}

const saved: unknown[][] = []
const notices: string[] = []
try {
  const page = await harness.mount({
    component: 'components/inventory/Inventory.tsx',
    props: {},
    app: {
      t: (key: string) => key, notify: (message: string) => { notices.push(message) }, user: USER, authReady: true, page: 'branches', settings: {}, language: 'en',
      fmtUSD: (value: number) => `$${value}`, fmtKHR: (value: number) => `${value}`, usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100,
      can: () => true, hasPermission: () => true, hasFeature: () => true, canAccessPage: () => true, getPermissionTier: () => 'full', canWriteToServer: true, navigateTo: () => {},
    },
    doubles: {
      'api/inventoryTransport.ts': {
        getInventoryMovements: async (query: Record<string, unknown>) => answer(query),
        getInventoryStats: async () => ({ item: {} }),
        getInventoryBootstrap: async () => ({}),
      },
      'utils/xlsxExport.ts': { downloadXLSX: (_name: string, rows: unknown[]) => { saved.push(rows) } },
      'api/branchTransport.ts': { getBranches: async () => [] },
    } as never,
  })
  await page.settle()
  const button = (match: (text: string, node: MemoryNode) => boolean) => page.findAll((node) => node.tagName === 'BUTTON' && match(node.textContent.trim(), node))[0]
  const press = async (node: MemoryNode | undefined, what: string) => {
    assert.ok(node, `${what}; the page reads: ${page.text().slice(0, 400)}`)
    await page.click(node)
    await page.settle()
  }
  const movementsTab = button((text) => /^movements|stock_movements|inventory_movements/i.test(text))
  if (movementsTab) await press(movementsTab, 'movements tab')
  await page.waitFor(() => !page.text().includes('loading movements'), 'the movements list')
  await press(button((_text, node) => String(propsOf(node)['aria-label'] || '') === 'Export'), 'export menu')
  await press(button((text) => /^export movements|^export_movements|export.*movements/i.test(text)), 'export item')
  const check = button((_text, node) => node.parentNode !== null && propsOf(node.parentNode)['data-export-step'] === 'check')
  if (check) await press(check, 'check step')
  for (let at = 0; at < 3 && !saved.length; at += 1) {
    await press(page.findAll((node) => node.tagName === 'BUTTON' && /^export$/i.test(node.textContent.trim()) && !propsOf(node).disabled).at(-1), 'Export button')
  }
  assert.equal(saved[0]?.length, all.length, `every movement of the dates is in the file (notices: ${notices.join(' / ')})`)
  await page.unmount()
  console.log('inventoryExportWholeRange: ok')
} finally { await harness.close() }
