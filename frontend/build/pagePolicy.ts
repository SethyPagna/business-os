// The page policy: which code, pictures and addresses a page may use.
//
// The addresses live in public/_headers, one line for every page. This module
// makes the strict form of that line for the built index.html: the blanket
// permission for inline scripts ('unsafe-inline') is replaced by the
// fingerprint of each inline script the build put there, so any other inline
// script does not run.
//
// PAGE_POLICY_MODE is the switch, and it is OFF:
//   'report'  nothing is blocked. A staff page tells our Worker what the
//             browser would have blocked (src/runtime/pagePolicyReport.ts);
//             the public shop tells nothing.
//   'block'   unknown code does not run. The policy is then also written into
//             index.html itself, because that copy goes with the document on
//             every way it is served: the static files, the Worker, and the
//             service worker's stored copy.
// Turning it on is a release of its own, after three things passed:
// e2e/page-policy.spec.ts, a real Google Translate run, and
// ops/scripts/page-policy-check.mjs against every live address (it finds a
// script that something in front of the Worker puts into our pages). Going
// back is the normal rollback.
import { createHash } from 'node:crypto'

export type PagePolicyMode = 'report' | 'block'
export const PAGE_POLICY_MODE: PagePolicyMode = 'report'

const REPORT_HEADER = 'Content-Security-Policy-Report-Only'
const BLOCK_HEADER = 'Content-Security-Policy'
const POLICY_LINE = /^([ \t]+)Content-Security-Policy-Report-Only:[ \t]*(.+?)[ \t]*$/m
// Cloudflare ignores a longer line without a word.
const MAX_HEADER_LINE = 2000

/** The policy as public/_headers states it. */
export function declaredPolicy(headersText: string): string {
  const match = POLICY_LINE.exec(headersText.replace(/\r\n?/g, '\n'))
  if (!match) throw new Error('public/_headers has no Content-Security-Policy-Report-Only line.')
  return match[2]
}

/** The fingerprint of every inline script a browser would run in this document. */
export function inlineScriptHashes(html: string): string[] {
  // A browser reads line ends as LF before it takes the fingerprint.
  const text = html.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, (comment) => (/<script/i.test(comment) ? '' : comment))
  const hashes = new Set<string>()
  for (const [, attributes, code] of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(attributes)) continue
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]?.toLowerCase()
    if (type && type !== 'module' && !/javascript|ecmascript/.test(type)) continue // data, never run
    hashes.add(`'sha256-${createHash('sha256').update(code, 'utf8').digest('base64')}'`)
  }
  return [...hashes]
}

/** The declared policy with fingerprints in place of the blanket inline permission. */
export function strictPolicy(policy: string, html: string): string {
  const hashes = inlineScriptHashes(html)
  if (!hashes.length) throw new Error('No inline script was found in index.html; the page policy would be made for another document.')
  let replaced = false
  const parts = policy.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, ...values] = part.split(/\s+/)
    if (name !== 'script-src' || !values.includes("'unsafe-inline'")) return part
    replaced = true
    return [name, ...values.flatMap((value) => (value === "'unsafe-inline'" ? hashes : [value]))].join(' ')
  })
  if (!replaced) throw new Error("The script-src of public/_headers no longer holds 'unsafe-inline'.")
  return parts.join('; ')
}

/** public/_headers for the build: the strict policy, reported or enforced. */
export function headersWithPolicy(headersText: string, policy: string, mode: PagePolicyMode): string {
  const line = `${mode === 'block' ? BLOCK_HEADER : REPORT_HEADER}: ${policy}`
  if (line.length + 2 > MAX_HEADER_LINE) throw new Error(`The page policy line is ${line.length} characters; ${MAX_HEADER_LINE} is the most a line may have.`)
  return headersText.replace(/\r\n?/g, '\n').replace(POLICY_LINE, (_whole, indent: string) => `${indent}${line}`)
}

/** index.html with the enforced policy as its second tag, right after the charset. */
export function htmlWithPolicy(html: string, policy: string): string {
  // A document cannot say who may frame it; the header does that.
  const own = policy.split(';').map((part) => part.trim()).filter((part) => part && !/^(frame-ancestors|report-uri|report-to|sandbox)\b/.test(part)).join('; ')
  const next = html.replace(/<meta\s+charset=[^>]*>/i, (charset) => `${charset}\n    <meta http-equiv="${BLOCK_HEADER}" content="${own}">`)
  if (next === html) throw new Error('index.html has no charset tag to put the page policy after.')
  return next
}
