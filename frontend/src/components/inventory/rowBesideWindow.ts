const pageOf = () => document.querySelector<HTMLElement>('[data-inventory-check-page]')

/**
 * The product a window was opened for stays in sight behind it (owner, 27 Dec 2026): its row is moved up until it stands above the window, never past the pinned controls.
 * Above the X too where there is room; with a phone keyboard up there is not, and the X (at the right) may lie over the end of the row.
 * A row that is already in sight is not moved. Called again whenever the window grows; `releaseRow` when it closes.
 */
export function keepRowInSight(productId: string, closeTop: number, panelTop: number): void {
  const page = pageOf()
  const row = page?.querySelector<HTMLElement>(`[data-inventory-check-row="${productId}"]`)
  if (!row || !page || typeof row.getBoundingClientRect !== 'function') return
  const box = row.getBoundingClientRect()
  const pinned = page.querySelector<HTMLElement>('[data-inventory-check-pinned]')
  const top = Math.max(page.getBoundingClientRect().top, pinned?.getBoundingClientRect().bottom ?? 0)
  const windowTop = closeTop - top >= box.height ? closeTop : panelTop
  // No room to show even the name between the pinned controls and the window: the list stays where it is.
  if (windowTop - top < 40) return
  const by = box.top < top ? box.top - top : Math.min(box.top - top, box.bottom - windowTop)
  if (by === 0 || (by < 0 && box.top >= top)) return
  // The last rows of a page have nothing below them to scroll into: the page is made longer while the window is open. A list shorter than the screen first has to fill it, so the room is measured again.
  // Important, because the page has its own bottom space on a phone, set the same way.
  const room = () => page.scrollHeight - page.clientHeight - page.scrollTop
  let extra = Number.parseFloat(page.style.getPropertyValue('padding-bottom')) || 0
  for (let turn = 0; turn < 3 && room() < by; turn++) {
    extra += turn === 0 ? by - room() : by - room() + page.clientHeight / 2
    page.style.setProperty('padding-bottom', `${Math.ceil(extra)}px`, 'important')
  }
  page.scrollTop += by
}

export function releaseRow(): void {
  pageOf()?.style?.removeProperty?.('padding-bottom')
}
