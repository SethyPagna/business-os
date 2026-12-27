import { oncePerTab } from './tabReports.ts'

// Tells our own Worker what the page policy (build/pagePolicy.ts) blocked, or
// would have blocked while it only reports. The header has no report address
// of its own on purpose: a browser posts there once per violation, and one
// noisy extension could use up the day's free requests.
type Violation = { effectiveDirective?: string; violatedDirective?: string; blockedURI?: string; blockedURL?: string; sourceFile?: string | null; disposition?: string }
type PolicyWindow = Pick<Window, 'addEventListener'> & {
  ReportingObserver?: new (tell: (reports: Array<{ body: unknown }>) => void, options: { types: string[]; buffered: boolean }) => { observe(): void }
}

// The rule and the address only: a path or a query can name a customer.
// null for what a browser or its extensions do by themselves.
export function describePolicyViolation(event: Violation): string | null {
  // Chrome may shorten an extension's address to its bare scheme.
  if (/^(?!https?:|blob:|data:)[a-z-]+(:|$)/i.test(String(event.sourceFile || '')) && !/^(inline|blob|data|https?)$/i.test(String(event.sourceFile))) return null
  const blocked = String(event.blockedURI || event.blockedURL || '')
  let source = blocked
  if (/^https?:|^wss?:/i.test(blocked)) {
    try { source = new URL(blocked).origin } catch { return null }
  } else if (!/^(inline|eval|wasm-eval|data|blob|data:.*|blob:.*)$/i.test(blocked)) return null
  else source = blocked.split(':')[0].toLowerCase()
  return `Page policy (${event.disposition || 'report'}): ${event.effectiveDirective || event.violatedDirective || 'unknown rule'} ${source}`
}

export function installPagePolicyReport(target: PolicyWindow, send: (message: string) => void): void {
  const isNew = oncePerTab(target, 'bos_page_policy_sent', 5)
  const tell = (violation: Violation) => {
    const message = describePolicyViolation(violation)
    if (message && isNew(message)) send(message)
  }
  target.addEventListener('securitypolicyviolation', tell)
  // What happened while the page was still being read, before this ran. A browser without it reports the rest.
  try { new target.ReportingObserver!((reports) => { for (const report of reports) tell(report.body as Violation) }, { types: ['csp-violation'], buffered: true }).observe() } catch { /* not in this browser */ }
}
