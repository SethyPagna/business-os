import { useEffect, useRef, useState } from 'react'
import { pollPortalTelegram, startPortalTelegram, type PortalTelegramStart } from '../../../api/portalPublicTransport.ts'
import { TelegramIcon } from '../../shared/BrandIcons.tsx'
import { LegalInlineLink } from '../legal/LegalPages.tsx'
import { LEGAL_PAGE_TITLE_KEY, legalCopy } from '../legal/legalContent.ts'
import { fillConsentLine } from '../legal/SignupConsentField.tsx'
import { isWebsiteBusy, readPortalErrorCode, websiteBusyText } from '../portalAccount.ts'
import { PORTAL_PRIMARY_BUTTON } from '../portalButtons.ts'
import { PRODUCT_BAND_CLASS, PRODUCT_MUTED_TEXT_CLASS } from '../portalProductSurfaces.ts'
import { PORTAL_SHEET_CORNER_PAD } from '../PortalSheet.tsx'

// "Continue with Telegram": this page starts a sign-in, the customer confirms it in Telegram, and this page asks the Worker until it has
// signed this browser in. After a reload the button goes on with the same sign-in: the Worker knows it by this browser's cookie.

type CopyFn = (key: string, fallback?: string, fallbackKm?: string) => string
type Step = 'idle' | 'starting' | 'waiting' | 'resting'

function startError(copy: CopyFn, failure: unknown): string {
  if (isWebsiteBusy(failure)) return websiteBusyText(copy)
  const code = readPortalErrorCode(failure)
  if (code === 'portal_telegram_paused') return copy('telegramPaused', 'Telegram sign-in is paused until 07:00.', 'ការចូលតាម Telegram ផ្អាករហូតដល់ម៉ោង 07:00។')
  if (code === 'rate_limited') return copy('telegramTooMany', 'Too many tries. Wait one minute.', 'ព្យាយាមច្រើនដងពេក។ សូមរង់ចាំមួយនាទី។')
  return copy('portalAccountGenericError', 'Something went wrong. Please try again.', 'មានបញ្ហា។ សូមព្យាយាមម្ដងទៀត។')
}

export default function PortalTelegramSignIn({ copy, language, onSignedIn, onUsePassword }: {
  copy: CopyFn
  /** The page's language. The policies are read in Khmer or in English, so the consent records one of these two. */
  language: string
  /** Reads who is signed in once the Worker has signed this browser in; false when that failed. */
  onSignedIn: () => Promise<boolean>
  onUsePassword: () => void
}) {
  const [step, setStep] = useState<Step>('idle')
  const [started, setStarted] = useState<PortalTelegramStart | null>(null)
  const [error, setError] = useState('')
  const latest = useRef({ copy, onSignedIn })
  latest.current = { copy, onSignedIn }
  const cancelled = useRef(false)

  const stop = (message = '') => { setStarted(null); setStep('idle'); setError(message) }

  const start = async () => {
    setStep('starting')
    setError('')
    try {
      setStarted(await startPortalTelegram(language === 'km' ? 'km' : 'en', cancelled.current))
      cancelled.current = false
      setStep('waiting')
    } catch (failure) {
      stop(startError(copy, failure))
    }
  }

  useEffect(() => {
    if (step !== 'waiting' || !started) return undefined
    const until = Date.now() + started.pollForMs
    let over = false
    let asking = false
    let attempt = 0
    let gap = started.retryAfterMs
    let timer = window.setTimeout(ask, gap)
    async function ask() {
      if (over || asking || !started) return
      window.clearTimeout(timer)
      asking = true
      try {
        const answer = await pollPortalTelegram(started.token, attempt += 1)
        if (over) return
        if (answer.status !== 'waiting') {
          over = true
          const signedIn = answer.status === 'signed_in'
          const known = signedIn && await latest.current.onSignedIn()
          stop(known ? '' : signedIn
            ? startError(latest.current.copy, null)
            : latest.current.copy('telegramEnded', 'This sign-in has ended. Press the button again.', 'ការចូលគណនីនេះបានបញ្ចប់ហើយ។ សូមចុចប៊ូតុងម្ដងទៀត។'))
          return
        }
        gap = answer.retryAfterMs
      } catch { /* no connection for a moment: the next question asks again */ } finally { asking = false }
      if (over) return
      if (Date.now() >= until) setStep('resting')
      else timer = window.setTimeout(ask, gap)
    }
    // Coming back from Telegram shows this page again: ask at once.
    const onVisible = () => { if (document.visibilityState === 'visible') void ask() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { over = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [step, started])

  // A page that stopped asking goes on when the customer comes back to it.
  useEffect(() => {
    if (step !== 'resting') return undefined
    const onVisible = () => { if (document.visibilityState === 'visible') setStep('waiting') }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [step])

  if (started) {
    return (
      <div data-portal-telegram="waiting" className="space-y-4">
        <div className={`${PORTAL_SHEET_CORNER_PAD} flex items-center gap-3`}>
          <span data-portal-telegram-code="" translate="no" className={`notranslate shrink-0 rounded-xl px-4 py-1 text-4xl font-bold tabular-nums ${PRODUCT_BAND_CLASS}`}>{started.code}</span>
          <div className="min-w-0 text-sm">
            <p className="font-semibold text-[#23201b] dark:text-neutral-100">{copy('telegramTapNumber', 'Tap this number in Telegram', 'ចុចលេខនេះក្នុង Telegram')}</p>
            <p className={PRODUCT_MUTED_TEXT_CLASS}>{copy('telegramNewHere', 'New here? Share your phone number there.', 'ទើបចូលលើកដំបូង? ចែករំលែកលេខទូរស័ព្ទនៅទីនោះ។')}</p>
          </div>
        </div>
        <a href={started.link} target="_blank" rel="noopener noreferrer" className={wideButtonClass}>
          <TelegramIcon className="h-4 w-4" aria-hidden="true" />
          {copy('telegramOpen', 'Open Telegram', 'បើក Telegram')}
        </a>
        <PhoneCode link={started.link} caption={copy('telegramScan', 'Or scan with your phone', 'ឬស្កេនដោយទូរស័ព្ទ')} />
        <div className="flex min-h-11 items-center justify-between gap-3 text-sm">
          {step === 'resting'
            ? <button type="button" onClick={() => setStep('waiting')} className={quietButtonClass}>{copy('telegramCheckAgain', 'Check again', 'ពិនិត្យម្ដងទៀត')}</button>
            : <p role="status" className={PRODUCT_MUTED_TEXT_CLASS}>{copy('telegramWaiting', 'Waiting for Telegram…', 'កំពុងរង់ចាំ Telegram…')}</p>}
          <button type="button" onClick={() => { cancelled.current = true; stop() }} className={quietButtonClass}>{copy('cancel', 'Cancel', 'បោះបង់')}</button>
        </div>
      </div>
    )
  }

  const policy = (page: 'terms' | 'privacy') => <LegalInlineLink page={page} label={legalCopy(copy, LEGAL_PAGE_TITLE_KEY[page])} />
  return (
    <div data-portal-telegram="start" className="space-y-3">
      <h2 className={`${PORTAL_SHEET_CORNER_PAD} flex items-center text-base font-semibold text-[#23201b] dark:text-neutral-100`}>{copy('signIn', 'Sign in')}</h2>
      {error ? <p role="alert" className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-700 dark:bg-rose-950 dark:text-rose-200">{error}</p> : null}
      <button type="button" onClick={() => { void start() }} disabled={step === 'starting'} className={wideButtonClass}>
        <TelegramIcon className="h-4 w-4" aria-hidden="true" />
        {copy('telegramContinue', 'Continue with Telegram', 'បន្តជាមួយ Telegram')}
      </button>
      <p className={`text-xs leading-relaxed ${PRODUCT_MUTED_TEXT_CLASS}`}>
        {fillConsentLine(copy('telegramConsentLine', 'By continuing, I confirm I am 16 or older and accept the {terms} and {privacy}.', 'ពេលបន្ត ខ្ញុំបញ្ជាក់ថាមានអាយុ ១៦ ឆ្នាំឡើងទៅ ហើយទទួលយក{terms} និង{privacy}។'), { terms: policy('terms'), privacy: policy('privacy') })}
      </p>
      <button type="button" onClick={onUsePassword} className={`${quietButtonClass} w-full`}>{copy('telegramUsePassword', 'Use password', 'ប្រើពាក្យសម្ងាត់')}</button>
    </div>
  )
}

// On a computer the bot is usually on the phone beside it. Without the picture the button above still works.
export function PhoneCode({ link, caption }: { link: string; caption: string }) {
  const [picture, setPicture] = useState('')
  useEffect(() => {
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return undefined
    let gone = false
    import('qrcode').then((qr) => qr.toDataURL(link, { margin: 1, width: 360 })).then((url) => { if (!gone) setPicture(url) }, () => {})
    return () => { gone = true }
  }, [link])
  if (!picture) return null
  return (
    <figure className="flex flex-col items-center gap-1">
      <img src={picture} alt="" className="h-44 w-44 rounded-xl border border-stone-300 dark:border-neutral-700" />
      <figcaption className={`text-xs ${PRODUCT_MUTED_TEXT_CLASS}`}>{caption}</figcaption>
    </figure>
  )
}

const wideButtonClass = `${PORTAL_PRIMARY_BUTTON} w-full rounded-xl py-2.5 disabled:opacity-60`
const quietButtonClass = 'inline-flex min-h-11 items-center justify-center rounded-xl border border-stone-300 bg-white px-4 text-sm font-semibold text-[#23201b] transition hover:bg-stone-100 dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800'
