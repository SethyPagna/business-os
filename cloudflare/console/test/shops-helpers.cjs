// Runs the REAL public/shops.js over a small stand-in document, its requests answered by the real
// console Worker. No browser: layout is not judged here.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { ROOT } = require('./harness.cjs')

class Node {
  constructor(tag) {
    Object.assign(this, { tag, children: [], dataset: {}, listeners: {}, className: '', own: '', text: '', hidden: false, disabled: false })
  }
  get value() { return this.text }
  set value(value) { this.text = String(value) }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join('') }
  set textContent(text) { this.own = String(text); this.children = [] }
  get elements() { return Object.fromEntries(this.all().filter((node) => node.name).map((node) => [node.name, node])) }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.own = ''; this.children = nodes }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ type, target: this, preventDefault() {} }) }
  all() { return [this, ...this.children.flatMap((child) => child.all())] }
}

class FormValues {
  constructor(form) { this.form = form }
  *[Symbol.iterator]() { for (const node of this.form.all()) if (node.name) yield [node.name, node.value] }
}

// client: a harness browser. page: 'shops' or 'home'.
async function openShops(client, page = 'shops') {
  const ids = Object.fromEntries(['lang', 'count', 'waiting', 'more', 'shops', 'message', 'shops-link'].map((id) => [id, new Node('div')]))
  const redirects = []
  const stored = new Map()
  let running = 0
  const document = {
    body: { dataset: { page } },
    documentElement: {},
    getElementById: (id) => ids[id],
    querySelectorAll: () => [],
    createElement: (tag) => new Node(tag),
    addEventListener: () => {},
  }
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
  const source = fs.readFileSync(path.join(ROOT, 'console', 'public', 'shops.js'), 'utf8')
  new Function('document', 'fetch', 'location', 'localStorage', 'FormData', source)(
    document, fetch, { replace: (to) => redirects.push(to) },
    { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    FormValues,
  )
  await settle()
  const find = (id, test) => ids[id].all().find(test)
  return {
    ids, redirects, stored, settle,
    text: (id) => ids[id].textContent,
    form: () => find('waiting', (node) => node.tag === 'form'),
    async press(label, id = 'waiting') { find(id, (node) => node.tag === 'button' && node.textContent === label).dispatch('click'); await settle() },
    async submit() { find('waiting', (node) => node.tag === 'form').dispatch('submit'); await settle() },
    shown: () => ids.waiting.all().filter((node) => node.className === 'error' && !node.hidden).map((node) => node.textContent),
    async language() { ids.lang.dispatch('click'); await settle() },
  }
}

module.exports = { openShops }
