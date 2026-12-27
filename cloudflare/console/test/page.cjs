// Runs the REAL page script (console/public/app.js) over a small stand-in document, its requests answered
// by the real console Worker of the harness. No browser: only what app.js itself reads and writes exists.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { ROOT } = require('./harness.cjs')

class Node {
  constructor(tag, doc) {
    Object.assign(this, { tag, doc, children: [], dataset: {}, attributes: {}, listeners: {}, className: '', text: '', hidden: false, disabled: false, own: '' })
    this.classList = {
      toggle: (name) => {
        const list = new Set(this.className.split(' ').filter(Boolean))
        if (!list.delete(name)) list.add(name)
        this.className = [...list].join(' ')
      },
    }
  }
  // A real control keeps text, whatever it is given.
  get value() { return this.text }
  set value(value) { this.text = String(value) }
  get textContent() { return this.own + this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('') }
  set textContent(text) { this.own = String(text); this.children = [] }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.own = ''; this.children = nodes }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return this.attributes[name] ?? null }
  removeAttribute(name) { delete this.attributes[name] }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  dispatch(type) { for (const fn of [...(this.listeners[type] || []), ...(this.doc.listeners[type] || [])]) fn({ type, target: this, preventDefault() {} }) }
  all() { return [this, ...this.children.filter((child) => typeof child !== 'string').flatMap((child) => child.all())] }
  focus() { this.doc.focused = this }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const publicFile = (name) => fs.readFileSync(path.join(ROOT, 'console', 'public', name), 'utf8')
// A page loads text.js before app.js.
const script = () => `${publicFile('text.js')}\n${publicFile('app.js')}`

// Sign in or Setup: the elements with an id and the boxes of each form, as the page's HTML has them.
async function openForms(client, name, { language = 'en' } = {}) {
  const html = publicFile(`${name}.html`)
  const doc = { listeners: {}, focused: null }
  const ids = {}
  for (const [, tag, attributes] of html.matchAll(/<(\w+)([^>]*)>/g)) {
    const id = /\bid="([\w-]+)"/.exec(attributes)?.[1]
    if (!id) continue
    ids[id] = new Node(tag, doc)
    ids[id].id = id
    ids[id].hidden = /\shidden\b/.test(attributes)
    ids[id].dataset.t = /\bdata-t="([a-z_]+)"/.exec(attributes)?.[1]
    for (const [, key, value] of attributes.matchAll(/\s(aria-[a-z]+)="([^"]*)"/g)) ids[id].setAttribute(key, value)
  }
  for (const [, id, inside] of html.matchAll(/<form id="([\w-]+)"[^>]*>([\s\S]*?)<\/form>/g)) {
    const form = ids[id]
    form.elements = [...inside.matchAll(/<input ([^>]*)>/g)].map(([, attributes]) => {
      const input = new Node('input', doc)
      input.name = /\bname="(\w+)"/.exec(attributes)[1]
      input.required = /\srequired\b/.test(attributes)
      input.maxLength = Number(/\bmaxlength="(\d+)"/.exec(attributes)?.[1] || 0)
      for (const [, key, value] of attributes.matchAll(/\s(aria-[a-z]+)="([^"]*)"/g)) input.setAttribute(key, value)
      form[input.name] = input
      return input
    })
    const submit = new Node('button', doc)
    form.querySelector = () => submit
    form.reset = () => { for (const input of form.elements) input.value = '' }
  }
  const calls = []
  const redirects = []
  let running = 0
  const document = {
    body: { dataset: { page: name } },
    documentElement: {},
    getElementById: (id) => ids[id],
    querySelectorAll: () => Object.values(ids).filter((node) => node.dataset.t),
    createElement: (tag) => new Node(tag, doc),
    addEventListener: () => {},
  }
  const fetch = async (url, options) => {
    calls.push({ url, body: options.body })
    running += 1
    try {
      const answer = await client.request(options.method, url, { body: options.body, headers: options.headers })
      return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body }
    } finally {
      running -= 1
    }
  }
  const FormValues = class {
    constructor(form) { this.form = form }
    *[Symbol.iterator]() { for (const input of this.form.elements) yield [input.name, input.value] }
  }
  const settle = async () => {
    for (let quiet = 0; quiet < 20;) {
      await tick()
      quiet = running ? 0 : quiet + 1
    }
  }
  new Function('document', 'fetch', 'location', 'localStorage', 'FormData', script())(
    document, fetch, { replace: (to) => redirects.push(to) }, { getItem: () => language, setItem: () => {} }, FormValues,
  )
  await settle()
  return {
    ids, calls, redirects,
    focused: () => doc.focused,
    box: (form, field) => ids[form][field],
    async submit(form, values = {}) {
      for (const [field, value] of Object.entries(values)) ids[form][field].value = value
      ids[form].dispatch('submit')
      await settle()
    },
    // What stands under one box: its words, or '' when there is none.
    error: (field) => (ids[`error-${field}`].hidden ? '' : ids[`error-${field}`].textContent),
    async press(id) { ids[id].dispatch('click'); await settle() },
    async language() { ids.lang.dispatch('click'); await settle() },
  }
}

// client: a harness browser. Returns the page once its first requests are answered.
// failing: { url: status } answers those reads with that status instead of asking the console.
async function openPlans(client, { language = 'en', failing = {} } = {}) {
  const doc = { listeners: {} }
  const ids = Object.fromEntries(['lang', 'editor', 'message', 'loading'].map((id) => [id, new Node('div', doc)]))
  const calls = []
  const redirects = []
  const timers = new Map()
  const stored = new Map([['lang', language]])
  let timerId = 0
  let running = 0
  let later = 0
  let held = null
  const document = {
    body: { dataset: { page: 'plans' } },
    documentElement: {},
    getElementById: (id) => ids[id],
    querySelectorAll: () => [],
    createElement: (tag) => new Node(tag, doc),
    addEventListener: (type, fn) => { (doc.listeners[type] ||= []).push(fn) },
  }
  const fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body })
    running += 1
    try {
      if (held) await new Promise((resolve) => held.push(resolve))
      if (failing[url]) return { ok: false, status: failing[url], json: async () => ({ code: 'server_error' }) }
      const answer = await client.request(options.method, url, { body: options.body, headers: options.headers })
      return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body }
    } finally {
      running -= 1
    }
  }
  new Function('Date', 'document', 'fetch', 'location', 'localStorage', 'setTimeout', 'clearTimeout', script())(
    { now: () => Date.now() + later }, document, fetch, { replace: (to) => redirects.push(to) },
    { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId },
    (id) => timers.delete(id),
  )

  const page = {
    calls, redirects,
    saves: () => calls.filter((call) => call.url === '/api/plans/draft').map((call) => JSON.parse(call.body)),
    // Waits until every request that is not held has been answered and handled.
    async settle() {
      for (let quiet = 0; quiet < 5;) {
        await tick()
        quiet = running && !held?.length ? 0 : quiet + 1
      }
    },
    // Answers wait until release() (all) or releaseOne() (the oldest).
    hold() { held = [] },
    async releaseOne() { held.shift()?.(); await page.settle() },
    async release() {
      const waiting = held || []
      held = null
      waiting.forEach((resolve) => resolve())
      await page.settle()
    },
    // Time passes: every timer due within ms runs.
    async pass(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms > ms) continue
        timers.delete(id)
        timer.fn()
      }
      await page.settle()
    },
    // The page's clock moves; the console's does not.
    age(ms) { later += ms },
    nodes: () => ids.editor.all(),
    async press(text) {
      const button = ids.message.all().find((node) => node.tag === 'button' && node.textContent === text)
      if (!button) throw new Error(`no button ${text} in the message`)
      button.dispatch('click')
      await page.settle()
    },
    message: () => ids.message.textContent,
    messageNode: ids.message,
    loading: ids.loading,
    control: (label) => page.nodes().find((node) => node.getAttribute('aria-label') === label),
    async toggleLanguage() { ids.lang.dispatch('click'); await page.settle() },
    // A keystroke leaves the box holding `value`.
    type(node, value) { node.value = value; node.dispatch('keydown'); node.dispatch('input') },
    async leave(node) { node.dispatch('change'); node.dispatch('blur'); await page.settle() },
    async enter(node, value) { page.type(node, value); await page.leave(node) },
  }
  await page.settle()
  return page
}

module.exports = { openPlans, openForms }
