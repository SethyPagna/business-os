// The strict page policy the build makes from public/_headers (build/pagePolicy.ts). e2e/page-policy.spec.ts opens every page shape
// with it enforced; this file holds what needs no browser: the fingerprints, the switch, and that no page code needs more than it gives.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PAGE_POLICY_MODE, declaredPolicy, headersWithPolicy, htmlWithPolicy, inlineScriptHashes, strictPolicy } from '../build/pagePolicy.ts'
import { describePolicyViolation, installPagePolicyReport } from '../src/runtime/pagePolicyReport.ts'

const frontend = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative: string) => fs.readFileSync(path.join(frontend, relative), 'utf8')
const fingerprint = (code: string) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`
const headers = read('public/_headers')
const declared = declaredPolicy(headers)

const page = [
  '<!DOCTYPE html><html><head>', '<meta charset="UTF-8" />', '<!-- an old <script>alert(1)</script> in a comment -->',
  '<script>first()</script>', '<script src="/a.js"></script>', '<script type="application/ld+json">{"a":1}</script>',
  '<script type="module">second()\r\nthird()</script>', '<script data-src-note="x">fourth()</script>', '</head><body></body></html>',
].join('\r\n')

assert.equal(PAGE_POLICY_MODE, 'report', 'the switch is off: turning it on is its own release, after the browser run and a real Google Translate run')
assert.deepEqual(inlineScriptHashes(page), [fingerprint('first()'), fingerprint('second()\nthird()'), fingerprint('fourth()')],
  'every inline script a browser runs, with line ends as the browser reads them; not files, data or comments')

const strict = strictPolicy(declared, page)
const scriptSource = strict.split('; ').find((part) => part.startsWith('script-src ')) || ''
assert.doesNotMatch(scriptSource, /unsafe-inline|unsafe-eval|https:(\s|$)|\*/, 'no blanket permission for scripts is left')
assert.ok(scriptSource.includes(fingerprint('first()')) && scriptSource.includes('https://translate.google.com'))
assert.throws(() => strictPolicy(declared, '<html></html>'), /No inline script/)
assert.throws(() => strictPolicy(declared.replace(" 'unsafe-inline' https://translate.google.com", ' https://translate.google.com'), page), /no longer holds/)

const reported = headersWithPolicy(headers, strict, 'report')
const enforced = headersWithPolicy(headers, strict, 'block')
assert.match(reported, /^ {2}Content-Security-Policy-Report-Only: default-src/m)
assert.doesNotMatch(reported, /^\s+Content-Security-Policy:/m, 'switched off, nothing is blocked')
assert.match(enforced, /^ {2}Content-Security-Policy: default-src/m)
assert.doesNotMatch(enforced, /^\s+Content-Security-Policy-Report-Only:/m)
assert.equal(enforced.split('\n').length, headers.replace(/\r\n/g, '\n').split('\n').length, 'every other line stays')
assert.throws(() => headersWithPolicy(headers, `${strict} ${'x'.repeat(2000)}`, 'report'), /2000 is the most/, 'a line Cloudflare would ignore stops the build')

const withTag = htmlWithPolicy(page, strict)
assert.match(withTag, /<meta charset="UTF-8" \/>\n\s*<meta http-equiv="Content-Security-Policy" content="default-src 'self'/, 'ahead of every script, behind the charset')
assert.doesNotMatch(withTag, /content="[^"]*frame-ancestors/, 'a document cannot say who may frame it; the header does')
assert.deepEqual(inlineScriptHashes(withTag), inlineScriptHashes(page), 'the tag changes no fingerprint')

for (const directive of ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'", "worker-src 'self'"]) {
  assert.ok(strict.split('; ').includes(directive), directive)
}

// Page code that the strict policy would stop. A person would meet it as a dead button, only after the switch is turned on.
const offenders: string[] = []
const walk = (dir: string) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (/\.(ts|tsx)$/.test(entry.name)) {
      const code = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      if (/<script[\s>]|\bnew Function\(|[^.\w]eval\(|['"`]javascript:(?!\W*['"`/|)])/.test(code)) offenders.push(path.relative(frontend, full).replace(/\\/g, '/'))
    }
  }
}
walk(path.join(frontend, 'src'))
assert.deepEqual(offenders, [], 'page code writes no script into a document and builds none from text')

// What the page tells about a violation: the rule and the address, never a path, a query or page content; each once, five at most.
assert.equal(describePolicyViolation({ effectiveDirective: 'img-src', blockedURI: 'https://pictures.example/customer/0123456789?phone=1', disposition: 'report' }), 'Page policy (report): img-src https://pictures.example')
assert.equal(describePolicyViolation({ effectiveDirective: 'script-src-elem', blockedURI: 'inline', disposition: 'enforce' }), 'Page policy (enforce): script-src-elem inline')
for (const own of ['chrome-extension://abc/x.js', 'moz-extension://abc', 'safari-web-extension://abc', 'about', '']) {
  assert.equal(describePolicyViolation({ effectiveDirective: 'script-src', blockedURI: own, disposition: 'report' }), null, `${own || 'nothing'} is the browser's own doing`)
}
assert.equal(describePolicyViolation({ effectiveDirective: 'img-src', blockedURI: 'https://ads.example/x', sourceFile: 'chrome-extension://abc/x.js' }), null, 'an extension that loads something')
assert.equal(describePolicyViolation({ effectiveDirective: 'script-src-elem', blockedURI: 'inline', sourceFile: 'chrome-extension' }), null, 'the same, shortened to the bare scheme')
for (const sourceFile of ['https://shop.example/assets/a.js', 'inline', 'blob', undefined]) {
  assert.ok(describePolicyViolation({ effectiveDirective: 'img-src', blockedURI: 'https://ads.example/x', sourceFile }), String(sourceFile))
}

// One tab: what was stopped before this code ran is told too (the browser keeps it), each once, five at most, also after a reload.
const stored = new Map<string, string>()
const picture = (host: string) => ({ effectiveDirective: 'img-src', blockedURI: `https://${host}.example/x`, disposition: 'report' })
const line = (host: string) => `Page policy (report): img-src https://${host}.example`
function openPage(early: unknown[], options: { observer?: boolean; storage?: boolean } = {}) {
  const sent: string[] = []
  let listener!: (event: unknown) => void
  class ReportingObserver {
    tell: (reports: unknown[]) => void
    options: { types: string[]; buffered: boolean }
    constructor(tell: (reports: unknown[]) => void, asked: { types: string[]; buffered: boolean }) { this.tell = tell; this.options = asked }
    observe() { if (this.options.buffered && this.options.types.includes('csp-violation')) this.tell(early.map((body) => ({ body }))) }
  }
  const page = {
    addEventListener: (_type: string, fn: (event: unknown) => void) => { listener = fn },
    ReportingObserver: options.observer === false ? undefined : ReportingObserver,
    get sessionStorage() {
      if (options.storage === false) throw new Error('refused')
      return { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } }
    },
  }
  installPagePolicyReport(page as unknown as Window, (message) => { sent.push(message) })
  return { sent, stop: (host: string) => listener(picture(host)) }
}
const first = openPage([{ effectiveDirective: 'script-src-elem', blockedURL: 'inline', disposition: 'report' }])
for (const host of ['a', 'a', 'b']) first.stop(host)
assert.deepEqual(first.sent, ['Page policy (report): script-src-elem inline', line('a'), line('b')])
const reloaded = openPage([{ effectiveDirective: 'script-src-elem', blockedURL: 'inline', disposition: 'report' }])
for (const host of ['a', 'c', 'd', 'e', 'f']) reloaded.stop(host)
assert.deepEqual(reloaded.sent, [line('c'), line('d')])
const bare = openPage([], { observer: false, storage: false })
for (const host of ['a', 'a']) bare.stop(host)
assert.deepEqual(bare.sent, [line('a')], 'an older browser in private mode still tells what happens from now on')

// The live check (ops/scripts/page-policy-check.mjs) finds a script that something in front of the Worker put into the page.
const { checkPage } = await import(new URL('../../ops/scripts/page-policy-check.mjs', import.meta.url).href)
const live = (html: string, policy: string | null, status = 200) => async () => new Response(html, { status, headers: policy ? { 'Content-Security-Policy-Report-Only': policy } : {} })
assert.deepEqual(await checkPage('https://shop.example/', live(page, strict)), { blocks: false, problems: [] })
const injected = page.replace('</body>', '<script>window.__CF$cv$params={}</script><script src="https://static.cloudflareinsights.com/beacon.min.js"></script></body>')
const found = await checkPage('https://shop.example/', live(injected, strict))
assert.equal(found.problems.length, 2)
assert.match(found.problems[0], /^1 inline script\(s\) our build did not write: 'sha256-/)
assert.match(found.problems[1], /https:\/\/static\.cloudflareinsights\.com$/)
for (const [added, says] of [
  ['<img src="/a.png" onerror="go()">', /event attribute on <img>/], ['<base href="https://evil.example/">', /a <base>/],
  ['<iframe src="https://evil.example/x"></iframe>', /a frame of https:\/\/evil\.example/], ['<!-- --!><script>go()</script><!-- -->', /comment that hides/],
] as const) assert.match((await checkPage('https://shop.example/', live(page.replace('</body>', `${added}</body>`), strict))).problems.join(), says)
for (const harmless of ['<p title="a onclick=b">on = off</p>', '<iframe src="/receipt"></iframe>']) {
  assert.deepEqual((await checkPage('https://shop.example/', live(page.replace('</body>', `${harmless}</body>`), strict))).problems, [], harmless)
}
assert.match((await checkPage('https://shop.example/', live(page, declared))).problems.join(), /still allows every inline script/)
assert.match((await checkPage('https://shop.example/', live(page, null, 503))).problems.join(), /503.*no page policy/)

console.log('PASS the strict page policy: fingerprints, switch off, headers and tag, no page code it would stop, short reports')
