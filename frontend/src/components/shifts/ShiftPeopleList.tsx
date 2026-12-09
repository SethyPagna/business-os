import { useApp } from '../../AppContext.tsx'
import type { ShiftPerson } from '../../api/shiftTransport.ts'
import ShiftPersonRow from './ShiftPersonRow.tsx'

type Props = {
  people: ShiftPerson[]
  hasMore: boolean
  onSelect: (person: ShiftPerson) => void
}

/** The opening level of Shift history: the accounts that have shifts, in the order the Worker sends them. */
export default function ShiftPeopleList({ people, hasMore, onSelect }: Props) {
  const { t } = useApp() as { t: (key: string) => string }
  if (people.length === 0) return <p className="rounded-lg border border-dashed border-gray-300 p-5 text-center text-sm text-gray-500 dark:border-zinc-600 dark:text-gray-400">{t('shift_history_empty')}</p>
  return (
    <div className="space-y-2">
      <ul className="max-h-[min(calc(65*var(--app-vh)),38rem)] space-y-2 overflow-y-auto overscroll-contain pr-1 [scrollbar-width:thin]">
        {people.map((person) => <li key={person.user_id}><ShiftPersonRow person={person} onSelect={onSelect} /></li>)}
      </ul>
      {hasMore ? <p className="text-xs text-gray-500 dark:text-gray-400">{t('shift_people_more').split('{count}').join(String(people.length))}</p> : null}
    </div>
  )
}
