import { readAllByCursor, type ExportRequest } from './exportSteps.ts'

const STEP = 100

type Row = Record<string, unknown> & { id: number | string }
type Query = Record<string, string | number | undefined>

/**
 * Every product the Products list asked with these filters holds, on all its pages. The server names the ids first, they are
 * read a step at a time by id (so an edit cannot move one onto a page already read), and the server names them again at the
 * end. A product that joined the list meanwhile is added, one that only left the filter (a sale) stays as read, and one
 * that no longer exists (merged, deleted) means no file.
 */
export async function readProductExportList(
  get: (path: string, signal: AbortSignal) => Promise<unknown>,
  filters: Query,
  changedMessage: string,
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
  picked?: number[],
): Promise<{ rows: Row[]; total: number; stopped: boolean }> {
  const path = (query: Query) => `/api/products/search?${new URLSearchParams(Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]))}`
  const readIds = async (signal: AbortSignal): Promise<number[]> => {
    const answer = await get(path({ ...filters, exportIds: 1 }), signal) as { ids?: unknown } | null
    if (!Array.isArray(answer?.ids)) throw new Error('')
    return answer.ids.map(Number)
  }
  const readPart = async (wanted: number[], signal: AbortSignal): Promise<Row[]> => {
    if (!wanted.length) return []
    const payload = await get(path({ ids: wanted.join(','), page: 1, pageSize: STEP, include: 'branch_stock,images' }), signal) as { items?: unknown } | null
    if (!Array.isArray(payload?.items)) throw new Error('')
    const found = new Map((payload.items as Row[]).map((row) => [Number(row.id), row]))
    return wanted.flatMap((id) => found.get(id) ?? [])
  }
  options.signal.throwIfAborted()
  const ids = picked ?? await readIds(options.signal)
  const answer = await readAllByCursor<Row>(async (after, signal) => {
    const start = after === null ? 0 : Number(after)
    const end = Math.min(start + STEP, ids.length)
    return { rows: await readPart(ids.slice(start, end), signal), next: end < ids.length ? String(end) : null, total: ids.length }
  }, (row) => Number(row.id), options)
  // Ticked products are these ids: nothing joins them, and one that is gone shows as a short count.
  if (picked || answer.stopped || answer.rows.length < ids.length) return answer
  const held = new Set(ids)
  const now = await readIds(options.signal)
  const listed = new Set(now)
  const added = now.filter((id) => !held.has(id))
  const toCheck = [...ids.filter((id) => !listed.has(id)), ...added]
  const rows = [...answer.rows]
  for (let at = 0; at < toCheck.length; at += STEP) {
    const wanted = toCheck.slice(at, at + STEP)
    const found = await readPart(wanted, options.signal)
    options.signal.throwIfAborted()
    if (found.length !== wanted.length) throw new Error(changedMessage)
    rows.push(...found.filter((row) => !held.has(Number(row.id))))
  }
  return { rows, total: ids.length + added.length, stopped: false }
}
