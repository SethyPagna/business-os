// Tells our own Worker what the page policy (build/pagePolicy.ts) blocked, or
// would have blocked while it only reports. The header has no report address
// of its own on purpose: a browser posts there once per violation, and one
// noisy extension could use up the day's free requests.
type Violation = { effectiveDirective?: string; violatedDirective?: string; blockedURI?: string; blockedURL?: string; sourceFile?: string | null; disposition?: string }
type PolicyWindow = Pick<Window, 'addEventListener'> & {
  sessionStorage?: Storage
  ReportingObserver?: new (tell: (reports: Array<{ body: unknown }>) => void, options: { types: string[]; buffered: boolean }) => { observe(): void }
}

const MAX_REPORTS_PER_TAB = 5
const SENT_KEY = 'bos_page_policy_sent'

// The rule and the address only: a path or a query can name a customer.
// null for what a browser or its extensions do by themselves.
export function describePolicyViolation(event: Violation): string | null {
  if (/^(?!https?:|blob:|data:)[a-z-]+:/i.test(String(event.sourceFile || ''))) return null
  const blocked = String(event.blockedURI || event.blockedURL || '')
  let source = blocked
  if (/^https?:|^wss?:/i.test(blocked)) {
    try { source = new URL(blocked).origin } catch { return null }
  } else if (!/^(inline|eval|wasm-eval|data|blob|data:.*|blob:.*)$/i.test(blocked)) return null
  else source = blocked.split(':')[0].toLowerCase()
  return `Page policy (${event.disposition || 'report'}): ${event.effectiveDirective || event.violatedDirective || 'unknown rule'} ${source}`
}

export function installPagePolicyReport(target: PolicyWindow, send: (message: string) => void): void {
  const sent = new Set<string>()
  try { for (const message of JSON.parse(target.sessionStorage?.getItem(SENT_KEY) || '[]')) sent.add(String(message)) } catch { /* private mode: once per page load */ }
  const tell = (violation: Violation) => {
    const message = describePolicyViolation(violation)
    if (!message || sent.has(message) || sent.size >= MAX_REPORTS_PER_TAB) return
    sent.add(message)
    try { target.sessionStorage?.setItem(SENT_KEY, JSON.stringify([...sent])) } catch { /* as above */ }
    send(message)
  }
  target.addEventListener('securitypolicyviolation', tell)
  // What happened while the page was still being read, before this ran. A browser without it reports the rest.
  try { new target.ReportingObserver!((reports) => { for (const report of reports) tell(report.body as Violation) }, { types: ['csp-violation'], buffered: true }).observe() } catch { /* not in this browser */ }
}
