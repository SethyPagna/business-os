import type { ShiftPerson, ShiftPersonStatus } from '../../api/shiftTransport.ts'

/**
 * The three levels of Shift history: the people, one person's shifts, one shift. The people level is the first thing shown, except
 * where it adds nothing: a launcher already limited to one account (Users, the profile), a viewer who may see only their own shifts
 * (the Worker says so in `scope`), and a search, which looks across every person.
 */
export function showsPeopleLevel(input: { userId: number | string | null | undefined; scope: 'all' | 'own' | null; query: string; person: ShiftPerson | null }): boolean {
  if (input.userId != null && String(input.userId) !== '') return false
  if (input.scope === 'own') return false
  if (input.query.trim() !== '') return false
  return input.person == null
}

const STATUS_KEYS: Record<ShiftPersonStatus, string> = {
  open: 'shift_status_open',
  left_open: 'shift_people_left_open',
  closed: 'shift_status_closed',
}

export function personStatusKey(status: ShiftPersonStatus): string {
  return STATUS_KEYS[status] ?? STATUS_KEYS.closed
}

/** The pill colours: Open green, Left open amber (as the left-open rows), Closed grey. */
export function personStatusClass(status: ShiftPersonStatus): string {
  if (status === 'open') return 'bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-300'
  if (status === 'left_open') return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
  return 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300'
}

export function personCountKey(count: number): string {
  return count === 1 ? 'shift_people_count_one' : 'shift_people_count'
}

/** The account name, or the shared staff label when the Worker knows none. */
export function personName(person: Pick<ShiftPerson, 'user_name'>, staffLabel: string): string {
  const name = (person.user_name ?? '').trim()
  return name || staffLabel
}
