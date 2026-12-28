import { useEffect, useState } from 'react'
import { connectPortalTelegram, getPortalTelegramSetup, type PortalTelegramSetup } from '../../../api/portalTransport.ts'
import { useApp as useAppHook } from '../../../app/AppContextCore.tsx'
import { fmtDateTime24 } from '../../../utils/formatters'
import { isAdminControlUser, type PermissionUser } from '../../../utils/permissions.ts'
import Sentences from '../../shared/Sentences.tsx'

// Website Editor > Features: "Continue with Telegram" for customers. The switch saves at once and by itself, apart from the editor's own Save;
// Connect tells the shop's bot to send to this shop. Administrators only, on the Worker too.

const SWITCH_KEY = 'customer_portal_telegram_signin_enabled'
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
  const on = settings[SWITCH_KEY] === 'true'

  useEffect(() => {
    if (!admin) return undefined
    let gone = false
    getPortalTelegramSetup().then((answer) => { if (!gone) setSetup(answer) }, () => { if (!gone) setSetup({ state: 'unreachable' }) })
    return () => { gone = true }
  }, [admin])

  if (!admin || !setup) return null

  const connect = async () => {
    setBusy(true)
    setSetup(await connectPortalTelegram().catch((): PortalTelegramSetup => ({ ...setup, state: 'unreachable' })))
    setBusy(false)
  }
  const turn = async (next: boolean) => {
    setBusy(true)
    try { await saveSettings({ [SWITCH_KEY]: String(next) }) } finally { setBusy(false) }
  }

  const connected = setup.state === 'connected'
  const words = t(`tg_signin_${setup.state}`).replace('{bot}', setup.bot ?? '').replace('{date}', setup.since ? fmtDateTime24(setup.since) : '')
  return (
    <div data-telegram-signin-panel={setup.state} className="space-y-2 rounded-2xl border border-slate-200 bg-white px-4 py-3">
      <label htmlFor="portal-telegram-signin" className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-sm font-medium text-slate-700">{t('tg_signin')}</span>
        {/* Off is always possible; on only when the bot answers, so no customer meets a dead button. */}
        <input id="portal-telegram-signin" type="checkbox" checked={on} disabled={busy || (!on && !connected)} onChange={(event) => { void turn(event.target.checked) }} />
      </label>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-sm">
          {connected ? <p className="text-slate-700">{words}</p> : <p role="status" className="ui-error"><Sentences text={words} /></p>}
          {setup.lastErrorAt ? <p className="ui-error mt-1">{t('tg_signin_last_error').replace('{date}', fmtDateTime24(setup.lastErrorAt))}</p> : null}
        </div>
        <button type="button" className="btn-secondary min-h-11 shrink-0" disabled={busy || setup.state === 'not_ready' || setup.state === 'staff_bot'} onClick={() => { void connect() }}>{t('tg_signin_connect')}</button>
      </div>
    </div>
  )
}
