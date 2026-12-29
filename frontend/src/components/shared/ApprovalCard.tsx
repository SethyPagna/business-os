import { useState } from 'react'
import { useApp } from '../../app/AppContextCore.tsx'
import { answerDiscountRequest, type DiscountAnswer, type WaitingDiscount } from '../../api/discountRequestTransport.ts'
import { discountLines, discountTitleText, linkedAnswer } from '../../utils/discountRequestText.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import { priceText } from '../../utils/pricing.ts'
import { approvalAnswered } from './waitingApprovals.ts'

const PLAIN_BUTTON = 'min-h-9 flex-1 rounded-lg border border-gray-300 px-2 text-sm font-medium text-gray-700 disabled:opacity-40 dark:border-gray-600 dark:text-gray-200'
const FIELD_LABEL = 'mb-0.5 block text-xs text-gray-500 dark:text-gray-400'

/** A discount somebody asked for: what, for whom, why, who and when. The same card in the pop-up, in the bell and on the Review page. */
export default function ApprovalCard({ request, canAnswer = true, onAnswered }: { request: WaitingDiscount; canAnswer?: boolean; onAnswered?: () => void }) {
  const { t, notify, fmtUSD } = useApp() as { t: (key: string) => string; notify: (text: string, kind: string) => void; fmtUSD: (amount: number) => string }
  const words = { t, fmtUSD }
  const [mode, setMode] = useState<'ask' | 'change' | 'reject'>('ask')
  const [note, setNote] = useState('')
  const [price, setPrice] = useState('')
  const [percent, setPercent] = useState('')
  const [priceMissing, setPriceMissing] = useState(false)
  const [working, setWorking] = useState(false)
  const before = request.price_before_usd
  // In whole cents, as it is typed: a price kept with more places is shown rounded up, and that would be above it.
  const highest = request.highest_usd === null ? null : Math.floor(request.highest_usd * 100 + 1e-6) / 100
  const done = () => { approvalAnswered(request.id); onAnswered?.() }

  const answer = async (choice: DiscountAnswer) => {
    if (working) return
    setWorking(true)
    try {
      await answerDiscountRequest(request.id, choice)
      done()
      notify('reject' in choice ? t('rejected') : choice.price_usd === undefined ? t('approved') : t('approval_given_at').replace('{price}', () => priceText(fmtUSD, choice.price_usd!)), 'success')
    } catch (error) {
      const { code, status } = (error ?? {}) as { code?: string; status?: number }
      setWorking(false)
      if (code === 'discount_price_invalid') return setPriceMissing(true)
      // Somebody else was faster, or nobody waits any more: the card has nothing left to ask.
      if (status !== 409 && status !== 404) return notify(t('approval_failed'), 'error')
      done()
      notify(t(code === 'discount_request_ended' ? code : 'approval_answered'), 'warning')
    }
  }
  const openChange = () => {
    setPrice(request.price_after_usd.toFixed(2)); setPercent(request.percent === null ? '' : String(request.percent)); setPriceMissing(false); setMode('change')
  }
  const type = (typed: { price: string } | { percent: string }) => {
    const linked = linkedAnswer(typed, before)
    setPriceMissing(false)
    if ('price' in typed) { setPrice(typed.price); setPercent(linked?.percent == null || linked.percent < 0 ? '' : String(linked.percent)) }
    else { setPercent(typed.percent); setPrice(linked ? linked.price.toFixed(2) : '') }
  }
  const send = () => {
    if (mode === 'reject') return void answer({ reject: note.trim() })
    const typed = linkedAnswer({ price }, before)
    if (!typed || (highest !== null && typed.price > highest)) return setPriceMissing(true)
    void answer({ price_usd: typed.price, note: note.trim() })
  }

  return (
    <div className="min-w-0 flex-1 text-left" data-approval-id={request.id}>
      <div className="flex flex-wrap items-center gap-x-2 text-sm font-semibold text-gray-900 dark:text-white">
        <span className="min-w-0 break-words">{discountTitleText(request, words)}</span>
        {request.below_cost ? <span className="rounded border border-red-300 px-1.5 text-xs font-medium text-red-700 dark:border-red-800 dark:text-red-300">{t('approval_below_cost')}</span> : null}
      </div>
      {discountLines(request, words).map((line) => <p key={line} className="break-words text-xs text-gray-900 dark:text-gray-100">{line}</p>)}
      <p className="break-words text-xs text-gray-500 dark:text-gray-400">{[request.requested_by, request.branch_name, fmtDateTime24(request.created_at)].filter(Boolean).join(' · ')}</p>
      {mode === 'change' ? (
        <div className="mt-2 flex gap-2">
          <label className="min-w-0 flex-1">
            <span className={FIELD_LABEL}>{t('price')}</span>
            <input name="approval_price" className="input w-full text-sm" inputMode="decimal" autoComplete="off" autoFocus disabled={working} aria-invalid={priceMissing || undefined} value={price}
              onChange={(event) => type({ price: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); send() } }} />
          </label>
          {before === null ? null : (
            <label className="w-20 shrink-0">
              <span className={FIELD_LABEL}>%</span>
              <input name="approval_percent" className="input w-full text-sm" inputMode="decimal" autoComplete="off" disabled={working} value={percent}
                onChange={(event) => type({ percent: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); send() } }} />
            </label>
          )}
        </div>
      ) : null}
      {priceMissing && mode === 'change' ? <p role="alert" className="ui-error-field mt-1">{highest === null ? t('approval_enter_price') : t('approval_price_up_to').replace('{price}', () => fmtUSD(highest))}</p> : null}
      {mode === 'ask' ? null : (
        <input
          name="approval_note"
          className="input mt-2 w-full text-sm"
          autoComplete="off"
          autoFocus={mode === 'reject'}
          maxLength={120}
          placeholder={t('note')}
          aria-label={t('note')}
          disabled={working}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); send() } }}
        />
      )}
      {canAnswer ? (
        <div className="mt-2 flex gap-2">
          {mode === 'ask' ? (
            <>
              <button type="button" className="min-h-9 flex-1 rounded-lg bg-blue-600 px-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-40" disabled={working} onClick={() => { void answer({}) }}>{t('approve')}</button>
              {request.can_change ? <button type="button" className={PLAIN_BUTTON} disabled={working} onClick={openChange}>{t('approval_change')}</button> : null}
              <button type="button" className={PLAIN_BUTTON} disabled={working} onClick={() => setMode('reject')}>{t('reject')}</button>
            </>
          ) : (
            <>
              <button type="button" className={`min-h-9 flex-1 rounded-lg px-2 text-sm font-medium text-white disabled:opacity-40 ${mode === 'reject' ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'}`} disabled={working} onClick={send}>{t(mode === 'reject' ? 'reject' : 'send')}</button>
              <button type="button" className={PLAIN_BUTTON} disabled={working} onClick={() => setMode('ask')}>{t('back')}</button>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
