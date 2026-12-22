import type { InventoryCheckTasksAnswer } from '../../api/inventoryChecksTransport.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** Whether the board has closed tasks beyond the page on screen, or the page on screen is not the first. */
export const hasClosedPages = (board: Pick<InventoryCheckTasksAnswer, 'closed'>) => !!board.closed && (board.closed.page > 1 || board.closed.more)

/** Previous / Next over the closed tasks (open tasks are on every page). Nothing is drawn for an older Worker or when one page holds all. */
export default function InventoryCheckTasksPager({ board, t, onPage }: { board: Pick<InventoryCheckTasksAnswer, 'closed'>; t: Translator; onPage: (page: number) => void }) {
  const closed = board.closed
  if (!closed || !hasClosedPages(board)) return null
  const button = 'inline-flex min-h-11 items-center rounded-lg border border-gray-300 bg-transparent px-3 text-xs font-medium text-gray-700 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:text-gray-200'
  return <nav data-tasks-pager className="mt-2 flex min-w-0 items-center justify-between gap-2 text-xs text-gray-600 dark:text-gray-300" aria-label={label(t, 'inventory_check_tasks_closed_pages', 'Closed tasks')}>
    <button type="button" data-tasks-prev className={button} disabled={closed.page <= 1} onClick={() => onPage(closed.page - 1)}>{label(t, 'previous', 'Previous')}</button>
    <span className="tabular-nums">{label(t, 'page', 'Page')} {closed.page}</span>
    <button type="button" data-tasks-next className={button} disabled={!closed.more} onClick={() => onPage(closed.page + 1)}>{label(t, 'next', 'Next')}</button>
  </nav>
}
