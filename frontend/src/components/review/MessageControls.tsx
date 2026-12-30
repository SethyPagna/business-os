import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import type { MessageScope } from '../../api/reviewQueueTransport.ts'

const PAGE_BUTTON = 'min-h-9 rounded-lg border border-gray-300 px-3 text-sm font-medium text-gray-700 disabled:opacity-40 dark:border-gray-600 dark:text-gray-200'
const SCOPE_WORDS: Record<MessageScope, [string, string]> = { for_me: ['messages_for_me', 'For me'], mine: ['messages_mine', 'Mine'], all: ['all', 'All'] }

type Words = (key: string, fallback: string) => string

export function MessageChips({ tr, scopes, selected, onPick }: { tr: Words; scopes: MessageScope[]; selected: MessageScope; onPick: (scope: MessageScope) => void }) {
  if (scopes.length < 2) return null
  return (
    <ChipRail label={tr('notes_messages', 'Messages')}>
      {scopes.map((scope) => <RailChip key={scope} selected={selected === scope} onClick={() => onPick(scope)}>{tr(...SCOPE_WORDS[scope])}</RailChip>)}
    </ChipRail>
  )
}

export function MessagePager({ tr, page, hasMore, busy, onPage }: { tr: Words; page: number; hasMore: boolean; busy: boolean; onPage: (page: number) => void }) {
  if (page === 1 && !hasMore) return null
  return (
    <div className="mt-3 flex items-center justify-center gap-3">
      <button type="button" className={PAGE_BUTTON} disabled={page === 1 || busy} onClick={() => onPage(page - 1)}>{tr('previous', 'Previous')}</button>
      <span className="text-xs text-slate-500">{page}</span>
      <button type="button" className={PAGE_BUTTON} disabled={!hasMore || busy} onClick={() => onPage(page + 1)}>{tr('next', 'Next')}</button>
    </div>
  )
}
