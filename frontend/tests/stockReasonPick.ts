// The saved reasons a mounted test offers, and the taps on the Reason of components/inventory/StockKindNote.tsx.
import { propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

export const SAVED_REASONS = { items: [
  { type: 'adjust', label: 'Broken', counts_as: 'broken' },
  { type: 'adjust', label: 'Correction', counts_as: 'none' },
  { type: 'adjust', label: 'Missing', counts_as: 'lost' },
  { type: 'adjust', label: 'Water damage', counts_as: null },
  { type: 'transfer', label: 'Restock shelf' },
] }
export const reasonsDouble = { 'api/inventoryTransport.ts': { getInventoryReasons: async () => SAVED_REASONS } }

const inFields = (node: MemoryNode): boolean => {
  for (let at: MemoryNode | null = node; at; at = at.parentElement) if (at.getAttribute('data-stock-kind-note') !== null) return true
  return false
}
/** The Reason's button, or undefined where only the Note is asked. `within`: of one line where several ask. */
export const reasonButton = (surface: MountedSurface, within?: MemoryNode): MemoryNode | undefined =>
  surface.findAll((node) => node.getAttribute('data-app-select-button') !== null && inFields(node) && (!within || within.contains(node)))[0]

async function opened(surface: MountedSurface, within?: MemoryNode): Promise<{ button: MemoryNode; options: MemoryNode[] }> {
  await surface.waitFor(() => { const button = reasonButton(surface, within); return Boolean(button) && !propsOf(button!).disabled }, 'the saved reasons')
  const button = reasonButton(surface, within)!
  await surface.click(button)
  return { button, options: surface.findAll((node) => node.getAttribute('role') === 'option' && !propsOf(node).disabled) }
}
export async function offeredReasons(surface: MountedSurface): Promise<string[]> {
  const { button, options } = await opened(surface)
  const texts = options.map((node) => node.textContent)
  await surface.click(button)
  return texts
}
export async function chooseReason(surface: MountedSurface, label: string, within?: MemoryNode): Promise<void> {
  const { options } = await opened(surface, within)
  const option = options.find((node) => node.getAttribute('data-app-select-option') === label)
  if (!option) throw new Error(`no reason ${label} among ${options.map((node) => node.textContent).join(', ')}`)
  await surface.click(option)
  await surface.settle()
}
