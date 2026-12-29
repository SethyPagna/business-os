import { useEffect, useState } from 'react'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import { useApp as useAppHook } from '../../app/AppContextCore.tsx'
import { D1_DAILY_LIMIT_EVENT, getDatabaseRefusal } from '../../api/http.ts'
import {
  READ_BUDGET_BANNER_KEYS, READ_BUDGET_BANNER_MESSAGES, READ_BUDGET_EVENT, getReadBudgetPause, readBudgetSentence, type ReadBudgetPause,
} from '../../api/readBudgetShed.ts'

const useApp = useAppHook as () => { t: (key: string) => string }

// The Worker paused a class of requests to keep selling running (api/readBudgetShed.ts). Selling, payments, returns and sign-in
// still work, so this is a notice and not an error; the database-limit bar (D1LimitBanner) takes the place when both hold.
export default function ReadBudgetBanner() {
  const { t } = useApp()
  const [pause, setPause] = useState<ReadBudgetPause | null>(() => getReadBudgetPause())
  const [limited, setLimited] = useState(() => !!getDatabaseRefusal())
  useEffect(() => {
    const onPause = () => setPause(getReadBudgetPause())
    const onLimit = (event: Event) => setLimited(!!(event as CustomEvent<{ active?: boolean }>).detail?.active)
    window.addEventListener(READ_BUDGET_EVENT, onPause)
    window.addEventListener(D1_DAILY_LIMIT_EVENT, onLimit)
    onPause()
    setLimited(!!getDatabaseRefusal())
    return () => {
      window.removeEventListener(READ_BUDGET_EVENT, onPause)
      window.removeEventListener(D1_DAILY_LIMIT_EVENT, onLimit)
    }
  }, [])
  if (!pause || limited) return null
  const key = READ_BUDGET_BANNER_KEYS[pause.code]
  const translated = t(key)
  const sentence = readBudgetSentence(translated && translated !== key ? translated : READ_BUDGET_BANNER_MESSAGES[pause.code], pause.timeText)
  const tone = pause.code === 'read_budget_reserved' ? 'is-error' : 'is-warn'
  return (
    <div role="status" className={`ui-notice is-bar w-full ${tone}`}>
      <AlertTriangle aria-hidden="true" />
      <span className="ui-notice-text">{sentence}</span>
    </div>
  )
}
