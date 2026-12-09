import { useApp } from '../../AppContext.tsx'
import { fmtDateOnly } from '../../utils/formatters.ts'
import type { ShiftPerson } from '../../api/shiftTransport.ts'
import { shiftCellTime } from './ShiftHeaderRow.tsx'
import { personCountKey, personName, personStatusClass, personStatusKey } from './shiftPeopleModel.ts'

type Props = { person: ShiftPerson; onSelect: (person: ShiftPerson) => void }

/** One account with shifts: a single button, name first, then its status, its last shift and how many shifts it has. */
export default function ShiftPersonRow({ person, onSelect }: Props) {
  const { t } = useApp() as { t: (key: string) => string }
  const { last } = person
  const opened = shiftCellTime(last.opened_at, last.business_date)
  const closed = last.closed_at ? shiftCellTime(last.closed_at, last.business_date) : ''
  const times = closed ? `${opened}–${closed}` : opened
  const branch = last.branch_name || t('all_branches')
  const count = t(personCountKey(person.shift_count)).split('{count}').join(String(person.shift_count))
  return (
    <button
      type="button"
      onClick={() => onSelect(person)}
      className="grid min-h-11 w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-xl border border-gray-200 bg-white p-2.5 text-left outline-none ring-blue-500 transition hover:bg-blue-50 focus-visible:ring-2 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-blue-950/20 sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]"
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:contents">
        <span className="min-w-0 max-w-full break-words text-sm font-semibold sm:max-w-[16rem] text-gray-900 dark:text-white">{personName(person, t('shift_staff'))}</span>
        <span className={`shrink-0 justify-self-start rounded-full px-2 py-0.5 text-xs font-semibold ${personStatusClass(person.status)}`}>{t(personStatusKey(person.status))}</span>
      </span>
      <span className="col-span-2 row-start-2 min-w-0 break-words text-xs text-gray-500 dark:text-gray-400 sm:col-span-1 sm:row-start-auto">
        {t('shift_people_last')}: {fmtDateOnly(last.business_date)} · {times} · {branch}
      </span>
      <span className="col-start-2 row-start-1 shrink-0 text-xs font-medium text-gray-700 dark:text-gray-200 sm:col-start-auto sm:row-start-auto">{count}</span>
    </button>
  )
}
