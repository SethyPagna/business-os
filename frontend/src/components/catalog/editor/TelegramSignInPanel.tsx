import { useEffect, useState } from 'react'
import { connectPortalTelegram, getPortalTelegramSetup, getPortalTelegramTry, startPortalTelegramTry, type PortalTelegramSetup, type PortalTelegramTry } from '../../../api/portalTransport.ts'
import { useApp as useAppHook } from '../../../app/AppContextCore.tsx'
import { fmtDateTime24 } from '../../../utils/formatters'
import { startVisibleInterval } from '../../../utils/visibilityPolling.ts'
import { isAdminControlUser, type PermissionUser } from '../../../utils/permissions.ts'
import Sentences from '../../shared/Sentences.tsx'
import { PhoneCode } from '../telegram/PortalTelegramSignIn.tsx'

// Website Editor > Features: "Continue with Telegram" for customers. The switch saves at once and by itself, apart from the editor's own Save;
// Connect tells the shop's bot to send to this shop, and Try proves with the real Telegram that a number is safe to accept; only then can the switch
// go on. Administrators only, on the Worker too.

const SWITCH_KEY = 'customer_portal_telegram_signin_enabled'
const ASK_MS = 3000
const FINAL_STEPS: ReadonlyArray<PortalTelegramTry['step']> = ['no-mark', 'card-passes', 'done']
const useApp = useAppHook as unknown as () => {
  t: (key: string) => string
  user: PermissionUser
  settings: Record<string, unknown>
  saveSettings: (updates: Record<string, unknown>) => Promise<unknown>
}

export default function TelegramSignInPanel() {
  const { t, user, settings, saveSettings } = useApp()
  const admin = isAdminControlUser(user)
  const [setup, setSetup] = useState<PortalTelegramSetup | null>(null)
  const [busy, setBusy] = useState(false)
  const [proof, setProof] = useState<PortalTelegramTry | null>(null)
  const [trial, setTrial] = useState<{ link: string; until: number } | null>(null)
  // The Worker's own word once it has answered: the try switches the sign-in on by itself.
  const on = proof ? proof.switch === 'true' : settings[SWITCH_KEY] === 'true'

  useEffect(() => {
    if (!admin) return undefined
    let gone = false
    getPortalTelegramSetup().then((answer) => { if (!gone) setSetup(answer) }, () => { if (!gone) setSetup({ state: 'unreachable' }) })
    getPortalTelegramTry().then((answer) => { if (!gone) setProof(answer) }, () => {})
    return () => { gone = true }
  }, [admin])

  useEffect(() => {
    if (!trial) return undefined
    // Paused while the tab is hidden, as it is while the person is in Telegram. A try that ran out meanwhile is read once more before the waiting ends.
    return startVisibleInterval(() => {
      const over = Date.now() >= trial.until
      getPortalTelegramTry().then((answer) => {
        setProof(answer)
        if (over || FINAL_STEPS.includes(answer.step)) setTrial(null)
      }, () => { if (over) setTrial(null) })
    }, ASK_MS)
  }, [trial])

  if (!admin || !setup) return null

  const connect = async () => {
    setBusy(true)
    setSetup(await connectPortalTelegram().catch((): PortalTelegramSetup => ({ ...setup, state: 'unreachable' })))
    setBusy(false)
  }
  const turn = async (next: boolean) => {
    setBusy(true)
    try {
      await saveSettings({ [SWITCH_KEY]: String(next) })
      setProof(await getPortalTelegramTry())
    } finally { setBusy(false) }
  }
  const tryIt = async () => {
    setBusy(true)
    try {
      const started = await startPortalTelegramTry()
      setProof((before) => before && { ...before, step: 'start' })
      setTrial({ link: started.link, until: Date.now() + started.expiresInSeconds * 1000 })
    } catch {
      setSetup({ ...setup, state: 'unreachable' })
    } finally { setBusy(false) }
  }

  const connected = setup.state === 'connected'
  const tried = proof?.tried === true
  const result = proof?.step === 'no-mark' ? 'tg_signin_try_no_mark' : proof?.step === 'card-passes' ? 'tg_signin_try_card' : null
  const words = t(`tg_signin_${setup.state}`).replace('{bot}', setup.bot ?? '').replace('{date}', setup.since ? fmtDateTime24(setup.since) : '')
  return (
    <div data-telegram-signin-panel={setup.state} className="space-y-2 rounded-2xl border border-slate-200 bg-white px-4 py-3">
      <label htmlFor="portal-telegram-signin" className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-sm font-medium text-slate-700">{t('tg_signin')}</span>
        {/* Off is always possible; on only when the bot answers, so no customer meets a dead button. */}
        <input id="portal-telegram-signin" type="checkbox" checked={on} disabled={busy || (!on && !(connected && tried))} onChange={(event) => { void turn(event.target.checked) }} />
      </label>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-sm">
          {connected ? <p className="text-slate-700">{words}</p> : <p role="status" className="ui-error"><Sentences text={words} /></p>}
          {setup.lastErrorAt ? <p className="ui-error mt-1">{t('tg_signin_last_error').replace('{date}', fmtDateTime24(setup.lastErrorAt))}</p> : null}
        </div>
        <button type="button" className="btn-secondary min-h-11 shrink-0" disabled={busy || setup.state === 'not_ready' || setup.state === 'staff_bot'} onClick={() => { void connect() }}>{t('tg_signin_connect')}</button>
      </div>
      {connected && !on ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 text-sm">
            {result ? <p role="status" className="ui-error"><Sentences text={t(result)} /></p>
              : <p className="text-slate-700"><Sentences text={t(trial ? 'tg_signin_try_phone' : tried ? 'tg_signin_try_off' : 'tg_signin_try_first')} /></p>}
          </div>
          <button type="button" className="btn-secondary min-h-11 shrink-0" disabled={busy || !proof} onClick={() => { void tryIt() }}>{t('tg_signin_try')}</button>
        </div>
      ) : null}
      {trial && !on ? (
        <div className="space-y-2">
          <a href={trial.link} target="_blank" rel="noopener noreferrer" className="btn-primary mx-auto flex min-h-11 w-full items-center justify-center sm:w-fit sm:px-8">{t('tg_signin_try_open')}</a>
          <PhoneCode link={trial.link} caption={t('tg_signin_try_scan')} />
        </div>
      ) : null}
    </div>
  )
}
