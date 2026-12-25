// Runs the REAL public/shops.js (and app.js for the home page) over a small stand-in document, its
// requests answered by the real console Worker. No browser: layout is not judged here.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { ROOT } = require('./harness.cjs')

// The node that last asked for the focus.
let focused = null

class Node {
  constructor(tag) {
    Object.assign(this, { tag, children: [], dataset: {}, attributes: {}, listeners: {}, className: '', own: '', text: '', hidden: false, disabled: false })
  }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return this.attributes[name] ?? null }
  focus() { focused = this }
  get value() { return this.text }
  set value(value) { this.text = String(value) }
  get textContent() { return this.own + this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('') }
  set textContent(text) { this.own = String(text); this.children = [] }
  get elements() { return Object.fromEntries(this.all().filter((node) => node.name).map((node) => [node.name, node])) }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.own = ''; this.children = nodes }
  removeAttribute(name) { delete this.attributes[name] }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ type, target: this, preventDefault() {} }) }
  all() { return [this, ...this.children.filter((child) => typeof child !== 'string').flatMap((child) => child.all())] }
}

class FormValues {
  constructor(form) { this.form = form }
  *[Symbol.iterator]() { for (const node of this.form.all()) if (node.name) yield [node.name, node.value] }
}

// The requests of one page, sent through the harness browser, and a wait for the last answer.
function bridge(client) {
  let running = 0
  const fetch = async (url, options) => {
    running += 1
    try {
      const answer = await client.request(options.method, url, { body: options.body, headers: options.headers })
      return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body }
    } finally {
      running -= 1
    }
  }
  const settle = async () => {
    for (let quiet = 0; quiet < 20;) {
      await new Promise((resolve) => setImmediate(resolve))
      quiet = running ? 0 : quiet + 1
    }
  }
  return { fetch, settle }
}

const publicFile = (name) => fs.readFileSync(path.join(ROOT, 'console', 'public', name), 'utf8')
const storage = (stored) => ({ getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) })
// A page loads text.js before its own script.
const withText = (script) => `${publicFile('text.js')}\n${script}`

// The home page: its Shops link is found in home.html and named by app.js.
async function openHome(client) {
  const key = /<a href="\/shops" data-t="([a-z_]+)">/.exec(publicFile('home.html'))?.[1]
  const link = new Node('a')
  link.dataset.t = key
  const ids = Object.fromEntries(['lang', 'who', 'tries', 'tries-count', 'signout', 'signout-all', 'message'].map((id) => [id, new Node('div')]))
  const redirects = []
  const document = {
    body: { dataset: { page: 'home' } },
    documentElement: {},
    getElementById: (id) => ids[id],
    querySelectorAll: () => (key ? [link] : []),
    createElement: (tag) => new Node(tag),
    addEventListener: () => {},
  }
  const { fetch, settle } = bridge(client)
  new Function('document', 'fetch', 'location', 'localStorage', withText(publicFile('app.js')))(
    document, fetch, { replace: (to) => redirects.push(to) }, storage(new Map()),
  )
  await settle()
  return {
    redirects,
    who: () => ids.who.textContent,
    link: () => link.textContent,
    message: () => ids.message.textContent,
    async press(id) { ids[id].dispatch('click'); await settle() },
    async language() { ids.lang.dispatch('click'); await settle() },
  }
}

// client: a harness browser. answered: false for a client whose requests never end.
// edit: [find, replace] puts one fault into shops.js, for a "red when" check.
async function openShops(client, { language = 'en', answered = true, edit } = {}) {
  let script = publicFile('shops.js')
  if (edit) {
    if (!script.includes(edit[0])) throw new Error(`mutant text not found: ${edit[0]}`)
    script = script.replace(edit[0], edit[1])
  }
  focused = null
  const tabs = ['waiting', 'decided', 'shops']
  const ids = Object.fromEntries(['lang', 'title', 'count', 'shop-count', 'done', 'loading', 'waiting', 'decided', 'shops', 'more', 'message',
    ...tabs.flatMap((tab) => [`tab-${tab}`, `panel-${tab}`, `head-${tab}`])].map((id) => [id, new Node('div')]))
  // The words that stand in shops.html; the "Show more" button and "Loading..." are two of them.
  const fixed = [...publicFile('shops.html').matchAll(/<(\w+)([^>]*)\bdata-shops="([a-z_]+)"([^>]*)>/g)].map(([, tag, before, key, after]) => {
    const id = /\bid="([a-z-]+)"/.exec(before + after)?.[1]
    const node = id ? ids[id] : new Node(tag)
    node.dataset.shops = key
    return node
  })
  const redirects = []
  const stored = new Map([['lang', language]])
  const document = {
    body: { dataset: { page: 'shops' } },
    documentElement: {},
    getElementById: (id) => ids[id],
    querySelectorAll: () => fixed,
    createElement: (tag) => new Node(tag),
    addEventListener: () => {},
  }
  const { fetch, settle } = bridge(client)
  new Function('document', 'fetch', 'location', 'localStorage', 'FormData', withText(script))(
    document, fetch, { replace: (to) => redirects.push(to) }, storage(stored), FormValues,
  )
  if (answered) await settle()
  const find = (id, test) => ids[id].all().find(test)
  return {
    ids, redirects, stored, settle,
    fixed: () => fixed.map((node) => node.textContent),
    focused: () => focused,
    text: (id) => ids[id].textContent,
    form: () => find('waiting', (node) => node.tag === 'form'),
    // Like a mouse: a disabled button does nothing. dispatch() on a node still calls its listeners.
    async press(label, id = 'waiting') {
      const button = find(id, (node) => node.tag === 'button' && node.textContent === label)
      if (!button.disabled) button.dispatch('click')
      await settle()
    },
    // The row of one request, and its Approve and Refuse buttons.
    row: (reference) => {
      const test = (node) => node.className === 'request' && node.textContent.includes(reference)
      return find('waiting', test) || find('decided', test)
    },
    async tab(name) { ids[`tab-${name}`].dispatch('click'); await settle() },
    // Waits for the page to reach a state while some call is still held.
    async until(done) {
      for (let turns = 0; !done(); turns += 1) {
        if (turns > 100000) throw new Error('the page never got there')
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    async submit() { find('waiting', (node) => node.tag === 'form').dispatch('submit'); await settle() },
    shown: () => ids.waiting.all().filter((node) => node.className === 'error' && !node.hidden).map((node) => node.textContent),
    async language() { if (!ids.lang.disabled) ids.lang.dispatch('click'); await settle() },
  }
}

module.exports = { openShops, openHome }
