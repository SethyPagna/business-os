/** Where a list that belongs to a field stands on the screen: under it, or above it when there is more room there. */
export type ListPlacement = { top: number; left: number; width: number; maxHeight: number }

export function placeList(field: DOMRect, listHeight: number, tallest = 288): ListPlacement {
  const viewport = window.visualViewport
  const viewportTop = viewport?.offsetTop || 0
  const viewportLeft = viewport?.offsetLeft || 0
  const viewportBottom = viewportTop + (viewport?.height || window.innerHeight)
  const viewportWidth = viewport?.width || window.innerWidth
  const below = Math.max(0, viewportBottom - field.bottom - 14)
  const above = Math.max(0, field.top - viewportTop - 14)
  const placeBelow = below >= listHeight || below >= above
  const maxHeight = Math.max(1, Math.min(tallest, placeBelow ? below : above))
  const height = Math.min(listHeight, maxHeight)
  const top = Math.max(viewportTop + 8, Math.min(placeBelow ? field.bottom + 6 : field.top - height - 6, viewportBottom - height - 8))
  const width = Math.min(Math.max(field.width, 112), viewportWidth - 16)
  const left = Math.max(viewportLeft + 8, Math.min(field.left, viewportLeft + viewportWidth - width - 8))
  return { top, left, width, maxHeight }
}
