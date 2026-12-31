import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmDialog from '../shared/ConfirmDialog'
import { stockKindNoteRefusal, type StockKindNoteAsks, type StockKindNoteValue } from '../../utils/stockKindNote.ts'
import StockKindNote from './StockKindNote.tsx'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string
/** One product whose reason or note is missing (`asks`: only one whose stock goes down needs the reason), or was refused by the server (`refusals`: red at once). */
export type SetCauseLine = { id: number; asks: StockKindNoteAsks; rows: Array<{ label: string; value: string }>; says: StockKindNoteValue; refusals: number }
export type SetCauses = ReadonlyMap<number, StockKindNoteValue>
type OpenQuestion = { lines: readonly SetCauseLine[]; resolve: (answer: SetCauses | null) => void }

function SetCausesDialog({ lines, tr, onAnswer }: { lines: readonly SetCauseLine[]; tr: Translate; onAnswer: (answer: SetCauses | null) => void }) {
  const [values, setValues] = useState<SetCauses>(() => new Map(lines.map(line => [line.id, line.says])))
  const [asked, setAsked] = useState<{ times: number; ids: readonly number[] }>({ times: 0, ids: [] })
  const list = useRef<HTMLUListElement>(null)
  const valueOf = (line: SetCauseLine) => values.get(line.id) ?? line.says
  const lacks = (line: SetCauseLine) => stockKindNoteRefusal(valueOf(line), line.asks) !== null
  const lowers = (line: SetCauseLine) => line.asks === 'reason-note'
  // The first of several red gaps gets the cursor.
  useEffect(() => {
    if (!asked.times) return
    const gap = list.current?.querySelector<HTMLElement>('[data-stock-gap]')
    ;(gap?.querySelector<HTMLElement>('button') ?? gap)?.focus()
  }, [asked])
  const confirm = () => {
    const ids = lines.filter(lacks).map(line => line.id)
    if (ids.length) setAsked(previous => ({ times: previous.times + 1, ids }))
    else onAnswer(values)
  }
  // What was given on the first line can serve every line that has nothing yet, a reason only from a line that asks one; a note a line has stays its own.
  const first = lines.find(line => lowers(line) && !lacks(line)) ?? lines.find(line => !lacks(line))
  const others = !first ? [] : lines.filter(line => lowers(line) ? lowers(first) && !valueOf(line).reason : lacks(line))
  const useForOthers = () => setValues(previous => new Map([...previous, ...others.map(line => [line.id, { reason: lowers(line) ? valueOf(first!).reason : valueOf(line).reason, note: valueOf(line).note || valueOf(first!).note }] as const)]))
  return <ConfirmDialog t={tr} title={lines.some(lowers) ? tr('stock_reason_choose', 'Choose a reason') : tr('inventory_check_reason_required', 'Enter why the count differs.')} confirmLabel={tr('inventory_check_set', 'Set')} typed={lines.some(line => valueOf(line).note.trim() !== line.says.note.trim())}
    onConfirm={confirm} onClose={() => onAnswer(null)}>
    <ul ref={list} data-set-causes className="min-w-0 divide-y divide-gray-200 dark:divide-gray-700">
      {lines.map(line => <li key={line.id} data-set-cause={line.id} className="flex min-w-0 flex-col gap-1 py-2 first:pt-0">
        {line.rows.map((row, index) => <p key={index} className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="min-w-0 break-words font-medium text-gray-900 dark:text-gray-100">{row.label}</span><span className="shrink-0 tabular-nums">{row.value}</span>
        </p>)}
        <StockKindNote value={valueOf(line)} asks={line.asks} tr={tr} refusals={line.refusals + (asked.ids.includes(line.id) ? asked.times : 0)} onEnter={confirm}
          onChange={next => setValues(previous => new Map(previous).set(line.id, next))} />
        {first?.id === line.id && others.length ? <button type="button" data-set-cause-use-for-others className="min-h-11 text-left text-xs font-medium text-blue-700 lg:min-h-8 dark:text-blue-300" onClick={useForOthers}>
          {tr('stock_reason_use_for_others', 'Use for all without a reason', 'ប្រើសម្រាប់ទាំងអស់ដែលគ្មានមូលហេតុ')}
        </button> : null}
      </li>)}
    </ul>
  </ConfirmDialog>
}

/** Asks the Reason and the Note of several products in one window, one line each: `askSetCauses(lines)` answers them by product, or null when the person goes back. */
export function useSetCausesDialog(tr: Translate) {
  const [question, setQuestion] = useState<OpenQuestion | null>(null)
  const open = useRef<OpenQuestion | null>(null)
  const settle = useCallback((answer: SetCauses | null) => { const asked = open.current; open.current = null; setQuestion(null); asked?.resolve(answer) }, [])
  // No caller waits for an answer that can no longer come.
  useEffect(() => () => { open.current?.resolve(null); open.current = null }, [])
  const askSetCauses = useCallback((lines: readonly SetCauseLine[]) => new Promise<SetCauses | null>(resolve => {
    open.current?.resolve(null)
    open.current = { lines, resolve }
    setQuestion(open.current)
  }), [])
  return { askSetCauses, setCausesDialog: question ? <SetCausesDialog lines={question.lines} tr={tr} onAnswer={settle} /> : null }
}
