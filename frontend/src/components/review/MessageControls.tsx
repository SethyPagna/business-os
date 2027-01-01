import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import type { MessageScope } from './messageRequests.ts'

const SCOPE_WORDS: Record<MessageScope, [string, string]> = { for_me: ['messages_for_me', 'For me'], mine: ['messages_mine', 'Mine'], all: ['all', 'All'] }

type Words = (key: string, fallback: string) => string

/** `returned`: my requests that were sent back to me. They stand in Mine, so the number stands on that chip. */
export function MessageChips({ tr, scopes, selected, returned, onPick }: { tr: Words; scopes: MessageScope[]; selected: MessageScope; returned: number; onPick: (scope: MessageScope) => void }) {
  if (scopes.length < 2) return null
  return (
    <ChipRail label={tr('notes_messages', 'Messages')}>
      {scopes.map((scope) => <RailChip key={scope} selected={selected === scope} onClick={() => onPick(scope)}>{tr(...SCOPE_WORDS[scope])}{scope === 'mine' && returned > 0 ? <span className="tabular-nums"> ({returned})</span> : null}</RailChip>)}
    </ChipRail>
  )
}
