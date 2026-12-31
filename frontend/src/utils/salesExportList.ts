import { readAllByCursor, type ExportRequest } from './exportSteps.ts'

const STEP = 100

type Query = Record<string, string | number | undefined>

/**
 * Every sale the Sales page's filters match, counted by the server and read by id (`afterId`), so a sale made while it reads
 * cannot push another out between two steps. The rows come back in the page's date order.
 */
export async function readSalesExportList<T extends { id: number | string; created_at?: unknown }>(
  get: (path: string, signal: AbortSignal) => Promise<unknown>,
  filters: Query,
  direction: 'asc' | 'desc',
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
): Promise<{ rows: T[]; total: number; stopped: boolean }> {
  const query = (extra: Query) => new URLSearchParams(Object.entries({ ...filters, ...extra })
    .filter(([, value]) => value !== undefined && value !== '') as string[][]).toString()
  const answer = await readAllByCursor<T>(async (after, signal) => {
    const counted = after === null ? await get(`/api/sales/stats?${query({})}`, signal) as { total_count?: number } | null : null
    const data = await get(`/api/sales?${query({ afterId: after ?? 0, limit: STEP })}`, signal)
    if (!Array.isArray(data)) throw new Error('')
    const rows = data as T[]
    return { rows, next: rows.length < STEP ? null : String(rows[rows.length - 1].id), total: counted?.total_count }
  }, (row) => Number(row.id), options)
  const time = (row: T) => String(row.created_at ?? '').replace('T', ' ')
  const sign = direction === 'asc' ? 1 : -1
  return { ...answer, rows: [...answer.rows].sort((a, b) => sign * (time(a) === time(b) ? Number(a.id) - Number(b.id) : time(a) < time(b) ? -1 : 1)) }
}
