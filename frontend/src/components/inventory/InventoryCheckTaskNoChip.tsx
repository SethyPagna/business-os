import { taskNumberText } from './inventoryCheckTaskText.ts'

/** The short id a task is known by (T-12), the same chip on the board, the task bar, Count sessions and the details sheet. Nothing for a task the Worker has not numbered. */
export default function TaskNoChip({ task }: { task: { task_no?: number | null } }) {
  const text = taskNumberText(task)
  return text ? <span data-task-no className="shrink-0 rounded-full bg-gray-100 px-1.5 text-[11px] font-semibold tabular-nums text-gray-700 dark:bg-zinc-800 dark:text-gray-200">{text}</span> : null
}
