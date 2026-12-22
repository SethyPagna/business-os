import type { InventoryCheckSession } from '../../api/inventoryChecksTransport.ts'

export type SessionEntry =
  | { kind: 'session'; item: InventoryCheckSession }
  | { kind: 'task'; taskId: string; task: NonNullable<InventoryCheckSession['task']>; /** The picker's pickup row, when this page holds it. */ pickup: InventoryCheckSession | null; /** The submission rows of the task on this page, newest first. */ submissions: InventoryCheckSession[]; /** The row that decided where the task sits in the list: the newest one. */ latest: InventoryCheckSession }

/**
 * One task, one row (owner, 4 Dec 2026): every pickup row and submission row that names the same task folds into a single entry that sits where the newest of them sits.
 * A row that names no task stays a session of its own. The list is the Worker's page, so a task whose other rows are on another page shows what this page holds.
 */
export function foldSessionsByTask(items: readonly InventoryCheckSession[]): SessionEntry[] {
  const entries: SessionEntry[] = []
  const groups = new Map<string, Extract<SessionEntry, { kind: 'task' }>>()
  for (const item of items) {
    const task = item.task
    const membership = item.scope?.membership
    if (!task?.id || (membership !== 'pickup' && membership !== 'submission')) { entries.push({ kind: 'session', item }); continue }
    let group = groups.get(task.id)
    if (!group) { group = { kind: 'task', taskId: task.id, task, pickup: null, submissions: [], latest: item }; groups.set(task.id, group); entries.push(group) }
    if (membership === 'pickup') { group.pickup = item; group.task = { ...group.task, ...task } } else group.submissions.push(item)
  }
  return entries
}
