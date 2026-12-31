#!/usr/bin/env node
// Is every script in a live page one our build put there?
//
// The page policy (frontend/build/pagePolicy.ts) allows our inline scripts by fingerprint. A service in front of the Worker can
// add its own script to the page (Cloudflare's bot checks do); once the policy blocks, that script stops, or whatever waits for
// it does. A test on this PC cannot see that, only the live page can. Run it before the switch is turned on and after a release.
//
//   node ops/scripts/page-policy-check.mjs https://shop.example https://admin.shop.example/login
//
// It asks for each page once, like a visitor, and sends nothing. Exit 0: nothing foreign found. Exit 1: something is.
// It reads the page as text: scripts, frames, event attributes and <base>. What a script adds later only a browser shows (the
// report the pages themselves send while the policy only reports).
import { pathToFileURL } from 'node:url'
import { inlineScriptHashes } from '../../frontend/build/pagePolicy.ts'

/** What the page's own policy would stop: the inline scripts without a fingerprint, and script files of other sites it does not name. */
export function strangersIn(html, policy, address) {
  const rule = policy.split(';').map((part) => part.trim().split(/\s+/)).find(([name]) => name === 'script-src')?.slice(1) || []
  const allowedSites = rule.filter((value) => /^https:\/\//.test(value))
  const inline = inlineScriptHashes(html).filter((hash) => !rule.includes(hash))
  const files = [...html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>]+)/gi)].map((match) => new URL(match[1], address))
    .filter((url) => url.origin !== new URL(address).origin && !allowedSites.includes(url.origin)).map((url) => url.origin)
  return { inline, files: [...new Set(files)], other: otherStrangers(html, address) }
}

/** Our pages have no event attribute and no <base>, and no frame of another site until a person asks for one. */
function otherStrangers(html, address) {
  const tags = [...html.replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2\s*>/gi, '$1').matchAll(/<([a-z][a-z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)]
  const found = new Set(html.includes('--!>') ? ['a comment that hides what follows it from this check'] : [])
  for (const [, name, attributes] of tags) {
    const tag = name.toLowerCase()
    if (/(^|[\s"'/])on[a-z]+\s*=/i.test(attributes.replace(/=\s*("[^"]*"|'[^']*')/g, '=""'))) found.add(`an event attribute on <${tag}>`)
    if (tag === 'base') found.add('a <base>')
    const source = /\ssrc\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]
    if (/^(iframe|frame|embed)$/.test(tag) && source && new URL(source, address).origin !== new URL(address).origin) found.add(`a frame of ${new URL(source, address).origin}`)
  }
  return [...found]
}

export async function checkPage(address, get = fetch) {
  const answer = await get(address, { headers: { Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(20_000) })
  const html = await answer.text()
  const policy = answer.headers.get('content-security-policy') || answer.headers.get('content-security-policy-report-only')
  const problems = []
  if (!answer.ok) problems.push(`the page answered ${answer.status}`)
  if (!policy) problems.push('the page carries no page policy')
  else if (/script-src[^;]*'unsafe-inline'/.test(policy)) problems.push('the policy still allows every inline script: this build is older than the strict policy')
  else {
    const { inline, files, other } = strangersIn(html, policy, answer.url || address)
    if (inline.length) problems.push(`${inline.length} inline script(s) our build did not write: ${inline.join(' ')}`)
    if (files.length) problems.push(`script files of other sites: ${files.join(' ')}`)
    if (other.length) problems.push(`not from our build: ${other.join(', ')}`)
  }
  return { blocks: answer.headers.has('content-security-policy'), problems }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const addresses = process.argv.slice(2)
  if (!addresses.length || addresses.some((address) => !/^https?:\/\//.test(address))) {
    console.error('usage: node ops/scripts/page-policy-check.mjs <https address> [more addresses]')
    process.exit(2)
  }
  let bad = 0
  for (const address of addresses) {
    const { blocks, problems } = await checkPage(address).catch((error) => ({ blocks: false, problems: [`no answer (${error.name})`] }))
    if (problems.length) bad += 1
    console.log(`${problems.length ? 'PROBLEM' : 'OK'} ${address} (policy ${blocks ? 'blocks' : 'only reports'})${problems.map((problem) => `\n  ${problem}`).join('')}`)
  }
  process.exit(bad ? 1 : 0)
}
