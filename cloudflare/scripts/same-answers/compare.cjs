'use strict'
// Two answers to the same question, compared whole: status, headers that carry meaning, every field, every row, the order of the rows. A difference is named by its field.

// Left out, by name: moments the Worker takes from its own clock while it answers. The value must still be a moment on both sides (or empty on both): a name on this list
// that holds something else, is filled on one side only or lies more than ten minutes (and the time of the run) apart is a difference like any other. scripts/test-same-answers-pure.cjs asks one version twice, the
// second time with its clock a minute further, and fails when a field moves that is not named here.
const MOMENTS = new Map([
  ['generatedAt', 'when a report was made'], ['stock_as_of', 'the moment the stock figures stand for'], ['bootedAt', 'when this copy of the Worker started'],
  ['now', "the server's clock"], ['timestamp', "the server's clock"],
])
const HEADERS = ['content-type', 'content-disposition', 'cache-control', 'location', 'x-total-count']
const KEYS = ['id', 'key', 'session_key', 'line_id', 'code', 'receipt_number', 'return_number', 'batch_id', 'product_id', 'productId', 'customer_id', 'branch_id', 'date', 'day', 'period', 'business_date', 'label', 'value', 'name']

const scalar = (value) => value === null || typeof value !== 'object'
const kindOf = (value) => (Array.isArray(value) ? 'list' : value === null ? 'empty' : typeof value)
const moment = (value) => (typeof value === 'number' ? value : typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(value) ? Date.parse(value) : NaN)
const sameTime = (a, b) => typeof a === typeof b && Math.abs(moment(a) - moment(b)) <= 600e3 + performance.now() // a question may be asked again at the very end of a long run
// A line written while the versions were asked (the shop is older than this process) carries the second of its own version.
const STARTED = Date.now() - performance.now()
const writtenNow = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?$/.test(value) && Date.parse(`${value.replace(' ', 'T').replace('Z', '')}Z`) >= STARTED - 1000
/** The mark of the next page, opened: it holds the place where this page ended. */
const opened = (value) => { try { return typeof value === 'string' && /^[\w-]{12,}$/.test(value) ? JSON.parse(Buffer.from(value, 'base64url').toString()) : null } catch { return null } }
const show = (value) => { const text = value === undefined ? '(not there)' : JSON.stringify(value); return text.length > 160 ? text.slice(0, 157) + '...' : text }

/** A name that tells the rows of both lists apart, or null when the rows are only known by what they hold. */
function rowName(a, b) {
  const rows = [...a, ...b]
  if (!rows.length || !rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return null
  return KEYS.find((key) => [a, b].every((list) => list.every((row) => row[key] !== undefined && row[key] !== null && scalar(row[key])) && new Set(list.map((row) => row[key])).size === list.length)) ?? null
}

/** Calls `found({ path, kind, before, after })` for each difference. Kinds: value, type, row missing, row too many, order, field missing, field added. */
function differences(before, after, found, path = '') {
  if (scalar(before) || scalar(after)) {
    if (Object.is(before, after)) return
    const name = path.slice(path.lastIndexOf('.') + 1)
    const marks = [opened(before), opened(after)], inside = []
    if (marks.every((mark) => mark && typeof mark === 'object')) differences(...marks, (one) => inside.push(one.kind))
    if ((MOMENTS.has(name) || (writtenNow(before) && writtenNow(after))) && sameTime(before, after) || (inside.length && inside.every((kind) => kind === 'moment'))) return found({ path, kind: 'moment', before, after })
    return found({ path, kind: kindOf(before) === kindOf(after) ? 'value' : 'type', before, after })
  }
  if (Array.isArray(before) !== Array.isArray(after)) return found({ path, kind: 'type', before, after })
  if (Array.isArray(before)) {
    const name = rowName(before, after), at = `${path}[]`
    if (name) {
      const old = new Map(before.map((row) => [row[name], row])), now = new Map(after.map((row) => [row[name], row]))
      for (const [key, row] of old) if (!now.has(key)) found({ path: at, kind: 'row missing', before: row, after: undefined })
      for (const [key, row] of now) if (!old.has(key)) found({ path: at, kind: 'row too many', before: undefined, after: row })
      const both = [...old.keys()].filter((key) => now.has(key)), order = [...now.keys()].filter((key) => old.has(key))
      if (both.some((key, i) => key !== order[i])) found({ path: at, kind: 'order', before: both.slice(0, 8), after: order.slice(0, 8) })
      for (const key of both) differences(old.get(key), now.get(key), found, at)
      return
    }
    const old = before.map((row) => JSON.stringify(row)), now = after.map((row) => JSON.stringify(row))
    if (old.length === now.length) {
      if (old.every((row, i) => row === now[i])) return
      if ([...old].sort().every((row, i, all) => row === [...now].sort()[i])) return found({ path: at, kind: 'order', before: before.slice(0, 5), after: after.slice(0, 5) })
      for (let i = 0; i < before.length; i += 1) differences(before[i], after[i], found, at)
      return
    }
    const left = new Map()
    for (const row of now) left.set(row, (left.get(row) ?? 0) + 1)
    for (const [i, row] of old.entries()) { if (left.get(row)) left.set(row, left.get(row) - 1); else found({ path: at, kind: 'row missing', before: before[i], after: undefined }) }
    for (const [row, n] of left) for (let i = 0; i < n; i += 1) found({ path: at, kind: 'row too many', before: undefined, after: JSON.parse(row) })
    return
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) found({ path: path ? `${path}.${key}` : key, kind: 'field missing', before: before[key], after: undefined })
    else differences(before[key], after[key], found, path ? `${path}.${key}` : key)
  }
  for (const key of Object.keys(after)) if (!(key in before)) found({ path: path ? `${path}.${key}` : key, kind: 'field added', before: undefined, after: after[key] })
}

const filled = (value) => typeof value === 'string' && value.trim() !== ''
const parsed = (value) => { try { return /^\s*[[{]/.test(value) ? JSON.parse(value) : undefined } catch { return undefined } }
/**
 * Calls `found({ path, kind, before, after })` for each text that `full` shows and `less` has empty ('empty'), not at all ('not there') or only in a row it lacks ('row missing').
 * For two people who ask the same version the same question; a text that is there but another one is no finding here.
 */
function emptied(full, less, found, path = '') {
  if (scalar(full)) {
    if (!filled(full)) return
    if (less === undefined || less === null || less === '') return found({ path, kind: less === undefined ? 'not there' : 'empty', before: full, after: less })
    const inside = full === less ? undefined : parsed(full)
    if (inside) emptied(inside, parsed(less), found, `${path}{}`)
    return
  }
  if (!Array.isArray(full)) { for (const key of Object.keys(full)) emptied(full[key], less?.[key], found, path ? `${path}.${key}` : key); return }
  const at = `${path}[]`, others = Array.isArray(less) ? less : []
  if (full.every(scalar)) {
    // A list of plain values: a row whose places mean something ([number, name, brand]) has its length on both sides, else the values themselves are looked for.
    if (full.length === others.length) { for (const [i, value] of full.entries()) emptied(value, others[i], found, `${path}[${i}]`) }
    else for (const value of full) if (filled(value) && !others.includes(value)) found({ path: at, kind: 'row missing', before: value, after: undefined })
    return
  }
  const name = others.length ? rowName(full, others) : null, rows = name ? new Map(others.map((row) => [row[name], row])) : null
  for (const [i, row] of full.entries()) {
    const other = rows ? rows.get(row[name]) : full.length === others.length ? others[i] : undefined
    if (other === undefined) found({ path: at, kind: 'row missing', before: row, after: undefined })
    else emptied(row, other, found, at)
  }
}

/** An answer as something to compare: JSON as it is, a file or a page by its lines. */
function readable(answer) {
  const headers = Object.fromEntries(HEADERS.map((name) => [name, answer.headers.get(name)]))
  return { status: answer.status, headers, body: answer.json ?? answer.text.split(/\r?\n/) }
}

/** A list of differences by address and field, each with how often and one example; `add` takes one pair of answers. */
function report() {
  const kinds = new Map(), moments = new Set()
  let asked = 0, equal = 0
  return {
    add(address, question, before, after) {
      asked += 1
      let clean = true
      differences(readable(before), readable(after), (d) => {
        if (d.kind === 'moment') { moments.add(d.path.slice(d.path.lastIndexOf('.') + 1)); return }
        if (d.kind !== 'field added') clean = false
        const key = `${address}|${d.path}|${d.kind}`
        const line = kinds.get(key) ?? { address, path: d.path, kind: d.kind, times: 0, questions: new Set(), example: null }
        line.times += 1; line.questions.add(question); line.example ??= { question, before: show(d.before), after: show(d.after) }
        kinds.set(key, line)
      })
      if (clean) equal += 1
      return clean
    },
    get asked() { return asked }, get equal() { return equal }, moments,
    lines: () => [...kinds.values()].map((line) => ({ ...line, questions: line.questions.size })),
    /** What counts against the new version: everything but fields it only adds. */
    faults: () => [...kinds.values()].filter((line) => line.kind !== 'field added'),
  }
}

module.exports = { MOMENTS, differences, emptied, readable, report, show }
