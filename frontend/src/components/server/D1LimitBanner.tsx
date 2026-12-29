import { useEffect, useState } from 'react'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import { useApp as useAppHook } from '../../app/AppContextCore.tsx'
import { D1_DAILY_LIMIT_EVENT, DATABASE_REFUSALS, getDatabaseRefusal, type DatabaseRefusalCode } from '../../api/http.ts'

const useApp = useAppHook as () => { t: (key: string) => string }

// The database refuses or does not answer (api/http.ts DATABASE_REFUSALS): while it holds, this one full-width bar says
// why. It is not the connection banner: the server answers, and nothing is retrying or refreshing.
export default function D1LimitBanner() {
  const { t } = useApp()
  const [code, setCode] = useState<DatabaseRefusalCode | null>(getDatabaseRefusal)
  useEffect(() => {
    const onChange = () => setCode(getDatabaseRefusal())
    window.addEventListener(D1_DAILY_LIMIT_EVENT, onChange)
    onChange()
    return () => window.removeEventListener(D1_DAILY_LIMIT_EVENT, onChange)
  }, [])
  if (!code) return null
  const { key, message } = DATABASE_REFUSALS[code]
  const translated = t(key)
  return (
    <div role="alert" className="ui-notice is-error is-bar w-full">
      <AlertTriangle aria-hidden="true" />
      <span className="ui-notice-text">{translated && translated !== key ? translated : message}</span>
    </div>
  )
}
