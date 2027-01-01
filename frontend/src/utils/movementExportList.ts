import { readAllByCursor, type ExportRequest } from './exportSteps.ts'

const STEP = 500

type Row = Record<string, unknown> & { id: number | string }

/**
 * Every stock movement the range and search hold, a step at a time by id, so a movement made meanwhile cannot push another
 * between two steps. The server counts them at the first step.
 */
export function readMovementExportList(
  get: (path: string, signal: AbortSignal) => Promise<unknown>,
  filters: Record<string, string | number | undefined>,
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
) {
  return readAllByCursor<Row>(async (after, signal) => {
    const query = new URLSearchParams(Object.entries({ ...filters, afterId: after ?? 0, pageSize: STEP })
      .filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]))
    const answer = await get(`/api/inventory/movements?${query}`, signal) as { items?: unknown; total?: number | null } | null
    if (!Array.isArray(answer?.items)) throw new Error('')
    const rows = answer.items as Row[]
    return { rows, next: rows.length === STEP ? String(rows[rows.length - 1].id) : null, total: answer.total }
  }, (row) => Number(row.id), options)
}
