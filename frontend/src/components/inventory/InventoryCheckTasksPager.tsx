import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import type { InventoryCheckTasksAnswer } from '../../api/inventoryChecksTransport.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** Whether the board has closed tasks beyond the page on screen, or the page on screen is not the first. */
export const hasClosedPages = (board: Pick<InventoryCheckTasksAnswer, 'closed'>) => !!board.closed && (board.closed.page > 1 || board.closed.more)

/** Back / Next over the closed tasks (open tasks are on every page). Nothing is drawn for an older Worker or when one page holds all. */
export default function InventoryCheckTasksPager({ board, t, onPage }: { board: Pick<InventoryCheckTasksAnswer, 'closed'>; t: Translator; onPage: (page: number) => void }) {
  const closed = board.closed
  if (!closed || !hasClosedPages(board)) return null
  const button = 'inline-flex min-h-10 items-center gap-0.5 px-2 text-xs font-medium text-gray-700 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:text-gray-200'
  return <nav data-tasks-pager className="mx-auto mt-2 flex w-fit max-w-full items-center rounded-lg border border-gray-300 bg-white text-xs text-gray-600 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-300" aria-label={label(t, 'inventory_check_tasks_closed_pages', 'Closed tasks')}>
    <button type="button" data-tasks-prev className={button} disabled={closed.page <= 1} onClick={() => onPage(closed.page - 1)}><ChevronLeft className="h-4 w-4" aria-hidden="true" />{label(t, 'back', 'Back')}</button>
    <span className="whitespace-nowrap px-2 tabular-nums">{label(t, 'page', 'Page')} {closed.page}</span>
    <button type="button" data-tasks-next className={button} disabled={!closed.more} onClick={() => onPage(closed.page + 1)}>{label(t, 'next', 'Next')}<ChevronRight className="h-4 w-4" aria-hidden="true" /></button>
  </nav>
}
