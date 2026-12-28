// What a person does with the Operation and Note rows of a count that differs, for the mounted tests (the rows are the shared StockKindNote).
import type { MemoryNode, MountedSurface } from './mountedComponentHarness.ts'

const inCause = (node: MemoryNode, type: string) => node.tagName === 'INPUT' && node.getAttribute('type') === type && !!node.closest('[data-check-cause]')
const held = (node: MemoryNode) => node as unknown as { value?: string; checked?: boolean }
/** The Note box of a count that differs. */
export const isCauseNote = (node: MemoryNode): boolean => inCause(node, 'text')
export const operationRadios = (surface: MountedSurface, kind?: 'count' | 'broken' | 'lost') => surface.findAll(node => inCause(node, 'radio') && (!kind || (held(node).value || node.getAttribute('value')) === kind))
export const chooseOperation = (surface: MountedSurface, radio: MemoryNode) => surface.call(radio, 'onChange', [{ target: radio }])
/** Says what every unexplained count asks: Count where an Operation is asked and none is chosen, and the note where it is empty. */
export async function sayCauses(surface: MountedSurface, note = 'Counted again') {
  for (const radio of operationRadios(surface, 'count')) {
    const group = radio.closest('[data-check-cause]')!
    if (!operationRadios(surface).some(node => group.contains(node) && held(node).checked)) await chooseOperation(surface, radio)
  }
  for (const field of surface.findAll(isCauseNote)) if (!held(field).value) await surface.type(field, note)
}
