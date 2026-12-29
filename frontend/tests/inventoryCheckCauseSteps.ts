// What a person does with the Reason and Note of a count that differs, for the mounted tests (the fields are the shared StockKindNote).
import { propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseReason, reasonButton } from './stockReasonPick.ts'

const inCause = (node: MemoryNode): boolean => !!node.closest('[data-check-cause]')
const valueOf = (node: MemoryNode) => (node as unknown as { value?: string }).value
/** The Note box of a count that differs. */
export const isCauseNote = (node: MemoryNode): boolean => node.tagName === 'INPUT' && node.getAttribute('type') === 'text' && inCause(node)
/** The counts below stock: each asks a Reason beside its Note. */
export const lowerCauses = (surface: MountedSurface): MemoryNode[] => surface.findAll(node => node.getAttribute('data-check-cause') === 'reason-note')
/** Says what every unexplained count asks: Correction where a Reason is asked and none is chosen, and the Note where it is empty. */
export async function sayCauses(surface: MountedSurface, note = 'Counted again') {
  for (const cause of lowerCauses(surface)) {
    await surface.waitFor(() => { const button = reasonButton(surface, cause); return !!button && !propsOf(button).disabled }, 'the saved reasons')
    if (/choose|ជ្រើសរើស/i.test(reasonButton(surface, cause)!.textContent)) await chooseReason(surface, 'Correction', cause)
  }
  for (const field of surface.findAll(isCauseNote)) if (!valueOf(field)) await surface.type(field, note)
}
