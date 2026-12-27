import type { MemoryNode, MountedSurface } from './mountedComponentHarness.ts'

// The dates products were last counted on are a choice inside Filters (owner, 27 Dec 2026), not a row of chips.
const panel = (surface: MountedSurface) => surface.findAll(node => node.getAttribute('data-filter-menu-section') !== null)
const section = (surface: MountedSurface) => panel(surface).find(node => node.getAttribute('data-filter-menu-section') === 'checkedOn')

/** Opens Filters and its date choice. Answers false when the panel offers no dates at all. */
export async function openDayFilter(surface: MountedSurface): Promise<boolean> {
  if (!panel(surface).length) await surface.click(surface.find(node => node.tagName === 'BUTTON' && /^filters/i.test(node.getAttribute('aria-label') ?? ''), 'Filters'))
  const days = section(surface)
  if (!days) return false
  if (!dayChoices(surface).length) await surface.click(surface.find(node => node.getAttribute('data-filter-value') === 'checkedOn', 'date choice'))
  return true
}
/** The choices of the open date section, in order: 'all', then 'YYYY-MM-DD'. */
export function dayChoices(surface: MountedSurface): MemoryNode[] {
  const days = section(surface)
  return days ? surface.findAll(node => node.getAttribute('role') === 'option' && days.contains(node)) : []
}
export const dayOf = (node: MemoryNode) => node.getAttribute('data-filter-choice')
export const dayChosen = (node: MemoryNode | undefined) => node?.getAttribute('aria-selected') === 'true'
