import type { ReactElement } from 'react'
import './web-api.ts'
import App from './App.tsx'
import { AppProvider } from './AppContext.tsx'
import RootErrorBoundary from './components/shared/RootErrorBoundary.tsx'
import { installPagePolicyReport } from './runtime/pagePolicyReport.ts'
import { installWindowErrorReport } from './runtime/windowErrorReport.ts'
import { reportClientCrash } from './utils/clientCrashReport.ts'

installWindowErrorReport(window, (error) => { void reportClientCrash(error, 'admin-window') })
// Staff pages only: visitors' browser extensions would use up the day's reports of the public site.
installPagePolicyReport(window, (message) => { void reportClientCrash(new Error(message), 'page-policy') })

// index.tsx awaits this in the AdminRoot lazy import (I6-1): a device set to
// Khmer gets its pack before the first render instead of an English flash.
export { primeStoredLanguagePack } from './AppContext.tsx'

export default function AdminRoot(): ReactElement {
  return (
    // Above AppProvider on purpose: a throw inside the provider's own first
    // render (blocked storage on iOS, a failed settings parse) used to take
    // the entire admin app to a blank white page with no console breadcrumb
    // the operator could act on.
    <RootErrorBoundary surface="admin-root">
      <AppProvider publicMode={false}>
        <App />
      </AppProvider>
    </RootErrorBoundary>
  )
}
