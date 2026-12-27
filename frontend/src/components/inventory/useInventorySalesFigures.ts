import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { readInventoryCheckSalesFigures } from '../../api/inventoryChecksTransport.ts'
import type { SalesColumn, SalesDays } from './config/inventoryCheckSalesColumns.ts'
import { indexSalesFigures, isCurrentAnswer, SALES_STALE_MS, salesFiguresAsk, salesFiguresFresh, salesFiguresQuery, type SalesFigure, type SalesFiguresAnswer } from './inventoryCheckSalesFigures.ts'

type Held = { key: string; at: number; byId: Record<string, SalesFigure>; range: { from: string; to: string } | null }

/** The Worker answers 403 inventory_check_field_hidden when the viewer lacks the sales field. */
const isSalesFieldHidden = (error: unknown): boolean => (error as { status?: unknown; code?: unknown } | null)?.status === 403 && (error as { code?: unknown }).code === 'inventory_check_field_hidden'

/**
 * The figures behind the optional sales columns: one request for the products of the current page, made only while a sales
 * column is shown. Turning columns on or off never asks again while figures for this page and period are held and fresh.
 */
export function useInventorySalesFigures({ shown, branchId, days, ids }: { shown: readonly SalesColumn[]; branchId: string; days: SalesDays; ids: readonly number[] }) {
  const idsKey = ids.join(',')
  const wanted = shown.length > 0
  const ask = useMemo(() => salesFiguresAsk({ shown: wanted ? shown : [], branchId, days, ids: idsKey ? idsKey.split(',').map(Number) : [] }), [wanted, branchId, days, idsKey])
  const askKey = ask?.key ?? null
  const askRef = useRef(ask)
  askRef.current = ask
  const keyRef = useRef(askKey)
  keyRef.current = askKey
  const [held, setHeld] = useState<Held | null>(null)
  const heldRef = useRef<Held | null>(null)
  heldRef.current = held
  const [failure, setFailure] = useState<{ key: string; denied: boolean } | null>(null)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    const current = askRef.current
    if (!current || salesFiguresFresh(heldRef.current, current.key, Date.now())) return
    const controller = new AbortController()
    const stillWanted = () => !controller.signal.aborted && isCurrentAnswer(current.key, keyRef.current)
    readInventoryCheckSalesFigures<SalesFiguresAnswer>(salesFiguresQuery(current), controller.signal).then(answer => {
      if (!stillWanted()) return
      const byId = indexSalesFigures(answer)
      if (!byId || Number(answer.days) !== current.days || String(answer.branchIds ?? answer.branchId) !== current.branchId) { setFailure({ key: current.key, denied: false }); return }
      setHeld({ key: current.key, at: Date.now(), byId, range: typeof answer.from === 'string' && typeof answer.to === 'string' ? { from: answer.from, to: answer.to } : null })
      setFailure(null)
    }, (error: unknown) => { if (stillWanted()) setFailure({ key: current.key, denied: isSalesFieldHidden(error) }) })
    return () => controller.abort()
  }, [askKey, nonce])

  useEffect(() => {
    if (!askKey) return
    const onVisible = () => {
      if (document.visibilityState === 'visible' && heldRef.current && Date.now() - heldRef.current.at >= SALES_STALE_MS) setNonce(value => value + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [askKey])

  const retry = useCallback(() => { setFailure(null); setNonce(value => value + 1) }, [])
  const current = askKey !== null && held?.key === askKey ? held : null
  return {
    failed: askKey !== null && failure?.key === askKey,
    /** The Worker refused the sales field (a grant changed mid-session): dashes stay and Retry would only be refused again. */
    denied: askKey !== null && failure?.key === askKey && failure.denied,
    range: current?.range ?? null,
    retry,
    /** undefined until the figures of THIS page and period are here (never another page's or period's). */
    figureOf: (id: unknown): SalesFigure | undefined => current?.byId[String(id)],
  }
}
