// What a deployment serves, as page tests see it. index.html names no shop: the
// Worker writes the deployment's identity into it. Here the Worker's REAL
// resolver and rewrite rules run on the raw file (HTMLRewriter itself exists
// only in workerd: cloudflare/scripts/test-client-identity-document-native.cjs).
// The first shop is cloudflare/wrangler.toml's [vars].
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as worker from '../../cloudflare/src/lib/clientIdentity.ts'
import * as hostGate from '../../cloudflare/src/lib/publicHostGate.ts'
import * as routes from '../../cloudflare/src/lib/documentRoutes.ts'
import { parseClientIdentity } from '../src/app/clientIdentity.ts'

const read = (path: string): string => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const config = read('../../cloudflare/wrangler.toml')
const start = config.search(/^\[vars\]\s*$/m)
if (start < 0) throw new Error('cloudflare/wrangler.toml has no [vars] table')
export const firstShopVars: Record<string, string> = {}
for (const line of config.slice(start).split('\n').slice(1)) {
  if (line.startsWith('[')) break
  const match = /^(BUSINESS_OS_[A-Z_]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line)
  if (match) firstShopVars[match[1]] = match[2]
}

export const firstShopWorkerIdentity = worker.resolveClientIdentity(firstShopVars)
export const firstShopIdentity = parseClientIdentity(JSON.parse(worker.clientIdentityJson(firstShopWorkerIdentity)))

// A made-up second shop: its own name, no icon set.
export const secondShopVars: Record<string, string> = {
  BUSINESS_OS_SHOP_NAME: 'Made Up Mart',
  BUSINESS_OS_PUBLIC_URL: 'https://mart.example',
  BUSINESS_OS_ADMIN_URL: 'https://admin.mart.example',
}

// documentIdentity.ts imports its siblings without an extension, which Node does not resolve.
type Element = { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void; setInnerContent(content: string, options?: { html: boolean }): void }
type Rewrite = { selector: string; element(element: Element): void }
type DocumentIdentity = {
  documentRewrites(input: { identity: worker.ClientIdentity; hostname: string; shopOrigin: string }): Rewrite[]
  shopOriginFrom(publicUrl: unknown, requestUrl: string): string
}
const rules = { exports: {} as DocumentIdentity }
new Function('require', 'module', 'exports', ts.transpileModule(read('../../cloudflare/src/lib/documentIdentity.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)((name: string) => {
  if (name === './clientIdentity') return worker
  if (name === './publicHostGate') return hostGate
  if (name === './documentRoutes') return routes
  throw new Error(`documentIdentity.ts imports ${name}, which this loader does not know`)
}, rules, rules.exports)

const escapeText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function tagElement(tag: { text: string }): Element {
  const attribute = (name: string) => new RegExp(`(\\s${name}=")([^"]*)(")`)
  return {
    getAttribute: (name) => attribute(name).exec(tag.text)?.[2] ?? null,
    setAttribute: (name, value) => { tag.text = tag.text.replace(attribute(name), (_, a: string, __, b: string) => `${a}${value.replace(/"/g, '&quot;')}${b}`) },
    setInnerContent: () => { throw new Error('a void element has no content') },
  }
}

function apply(html: string, rule: Rewrite): string {
  let applied = 0
  const inner = (pattern: RegExp): string => html.replace(pattern, (_, open: string, content: string, close: string) => {
    let next = content
    rule.element({ getAttribute: () => null, setAttribute: () => {}, setInnerContent: (value, options) => { applied += 1; next = options?.html ? value : escapeText(value) } })
    return `${open}${next}${close}`
  })
  let result: string
  const byAttribute = /^(meta|link)\[(\w+)="([^"]+)"\]$/.exec(rule.selector)
  const title = /^h1\.business-os-initial-title > span\[(data-business-os-\w+)\]$/.exec(rule.selector)
  if (rule.selector === 'title') result = inner(/(<title>)([^<]*)(<\/title>)/)
  else if (title) result = inner(new RegExp(`(<h1 class="business-os-initial-title">(?:(?!</h1>)[\\s\\S])*?<span ${title[1]}>)([^<]*)(</span>)`))
  else if (byAttribute) {
    // Comments and scripts name these tags too; only real tags are rewritten.
    result = html.split(/(<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>)/).map((part, index) => (index % 2 ? part
      : part.replace(new RegExp(`<${byAttribute[1]}\\b[^>]*\\s${byAttribute[2]}="${byAttribute[3]}"[^>]*>`, 'g'), (text) => {
        const tag = { text }
        applied += 1
        rule.element(tagElement(tag))
        return tag.text
      }))).join('')
  } else throw new Error(`unknown selector ${rule.selector}`)
  if (!applied) throw new Error(`nothing matches ${rule.selector}`)
  return result
}

/** index.html as the Worker serves it on this host under these settings. */
export function servedDocument(html: string, hostname: string, vars: Record<string, string> = firstShopVars): string {
  const identity = worker.resolveClientIdentity(vars)
  const shopOrigin = rules.exports.shopOriginFrom(vars.BUSINESS_OS_PUBLIC_URL, `https://${hostname}/`)
  return rules.exports.documentRewrites({ identity, hostname, shopOrigin }).reduce(apply, html.replace(/\r\n/g, '\n'))
}

/**
 * Runs the document's own start script over the tags the document holds and
 * returns every identity value it changed. A served document already holds the
 * shop's words, so the answer for one is [].
 * content: what the identity tag holds; null is a document without the tag.
 */
export function startScriptChanges(html: string, hostname: string, pathname = '/', content: string | null = identityContentOf(html)): string[] {
  const start = html.indexOf('<script>')
  const script = /\(function setInitialBusinessOsRoute\(\)[\s\S]*?\}\(\)\)/.exec(html)![0]
  const head = html.slice(0, start).replace(/<!--[\s\S]*?-->/g, '')
  const tags = [...head.matchAll(/<(meta|link)\b([^>]*)>/g)].map(([, name, attributes]) => ({
    name,
    attrs: new Map([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])),
  }))
  const element = (attrs: Map<string, string>) => ({
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attrs.set(name, value) },
  })
  const matching = (selector: string) => {
    const [, name, key, value] = /^(meta|link)\[(\w+)="([^"]+)"\]$/.exec(selector)!
    return tags.filter((tag) => tag.name === name && tag.attrs.get(key) === value)
  }
  const identity = element(new Map(content === null ? [] : [['content', content]]))
  const title = /<title>([^<]*)<\/title>/.exec(head)![1]
  const snapshot = () => tags.filter((tag) => tag.attrs.get('name') !== 'business-os-identity' && tag.attrs.get('name') !== 'viewport')
    .map((tag) => [...tag.attrs].map(([key, value]) => `${key}=${value}`).join(' '))
  const before = snapshot()
  const document = {
    title,
    documentElement: { setAttribute: () => {} },
    head: { appendChild: (node: unknown) => node },
    createElement: () => element(new Map()),
    querySelector: (selector: string) => {
      if (selector === 'meta[name="business-os-identity"]') return content === null ? null : identity
      const [tag] = matching(selector)
      return tag ? element(tag.attrs) : null
    },
    querySelectorAll: (selector: string) => matching(selector).map((tag) => element(tag.attrs)),
  }
  vm.runInNewContext(script, { window: { location: { hostname, pathname, search: '', hash: '', replace: () => {} } }, document })
  const changes = snapshot().flatMap((after, index) => (after === before[index] ? [] : [`${before[index]} -> ${after}`]))
  return document.title === title ? changes : [`title ${title} -> ${document.title}`, ...changes]
}

/** The identity tag's content as a browser reads the attribute ('' when the tag is missing). */
export const identityContentOf = (html: string): string => (/<meta name="business-os-identity" content="([^"]*)"/.exec(html)?.[1] ?? '')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
