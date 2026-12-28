import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { ADMIN_ORIGIN, seedDeviceSettings } from './harness'
import { APP_ROOT, E2E_ACCOUNTS, signIn } from './session'

/** A Khmer phone at 360 px, the narrowest and longest case, signed in on one staff page. */
export async function openKhmerPhone(page: Page, context: BrowserContext, path: string, width = 360): Promise<void> {
  await page.setViewportSize({ width, height: 800 })
  // The sign-in helper reads the English form; the language is chosen for the page under test.
  // cashier_a carries the fixture administrator's role; 'admin' signs in as e2e_admin, which the helper's check refuses.
  await signIn(page, E2E_ACCOUNTS.cashierA)
  await seedDeviceSettings(context, ADMIN_ORIGIN, { language: 'km' })
  await page.goto(`${ADMIN_ORIGIN}${path}`)
  await expect(page.locator(APP_ROOT)).toBeVisible()
}

/** What a row does that a phone user cannot see: content past its box, a second line, a cut label. */
export async function rowFaults(row: Locator): Promise<string[]> {
  return row.evaluate((element) => {
    const faults: string[] = []
    const box = element.getBoundingClientRect()
    if (element.scrollWidth > element.clientWidth + 1) faults.push(`content ${element.scrollWidth}px in a ${element.clientWidth}px box`)
    const shown = Array.from(element.querySelectorAll('button')).filter((button) => button.getBoundingClientRect().width > 0)
    for (const button of shown) {
      const rect = button.getBoundingClientRect()
      const name = (button.getAttribute('aria-label') || button.textContent || '').trim()
      if (rect.right > Math.min(box.right, window.innerWidth) + 1 || rect.left < box.left - 1) faults.push(`outside: ${name}`)
      if (Array.from(button.querySelectorAll('span')).some((span) => span.getBoundingClientRect().width > 0 && span.scrollWidth > span.clientWidth + 1)) faults.push(`cut: ${name}`)
      // The tap area: the button plus what around it still answers for it (a small chip carries an invisible edge).
      const takes = (y: number) => { const hit = document.elementFromPoint(rect.left + rect.width / 2, y); return !!hit && button.contains(hit) }
      let tap = rect.height
      while (tap < 40 && takes(rect.top - (tap - rect.height) / 2 - 0.25) && takes(rect.bottom + (tap - rect.height) / 2 + 0.25)) tap += 1
      if (tap < 39.5) faults.push(`short: ${name} ${Math.round(tap)}px`)
    }
    if (new Set(shown.map((button) => Math.round(button.getBoundingClientRect().top / 8))).size > 1) faults.push('more than one line')
    return faults
  })
}

/** Picks a row's choice as a person does: its button when it is on screen, otherwise from "...". The row then shows it chosen. */
export async function chooseInRow(page: Page, row: Locator, name: string): Promise<void> {
  await expect(row).toBeVisible()
  // A late font changes the widths and so what is folded.
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const chip = row.getByRole('button', { name, exact: true })
  if (await chip.isVisible()) await chip.click()
  else await (await openMore(page, row)).getByRole('menuitemradio', { name, exact: true }).click()
  await expect(chip).toBeVisible()
  await expect(chip).toHaveAttribute('aria-pressed', 'true')
}

/** Picks a section of a page: from the list at the left on a wide PC, otherwise from the row at the top. */
export async function chooseSection(page: Page, label: string, name: string): Promise<void> {
  const side = page.getByRole('navigation', { name: label, exact: true }), row = page.getByRole('group', { name: label, exact: true })
  await expect(side.or(row)).toBeVisible()
  if (!(await side.isVisible())) return chooseInRow(page, row, name)
  const button = side.getByRole('button', { name, exact: true })
  await button.click()
  await expect(button).toHaveAttribute('aria-current', 'page')
}

/** Opens the row's "..." list and returns it; Escape must hand focus back to the button. */
export async function openMore(page: Page, row: Locator): Promise<Locator> {
  const more = row.locator('[data-rail-more] button')
  await expect(more).toHaveAttribute('aria-haspopup', 'menu')
  await more.focus()
  await page.keyboard.press('Enter')
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(more).toBeFocused()
  await more.click()
  await expect(menu).toBeVisible()
  return menu
}
