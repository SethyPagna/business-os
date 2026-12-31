'use strict'
// Two answers to the same question, compared whole: status, headers that carry meaning, every field, every row, the order of the rows. A difference is named by its field.

// Left out, by name: moments the Worker takes from its own clock while it answers. The value must still be a moment on both sides (or empty on both): a name on this list
// that holds something else, or is filled on one side only, is a difference like any other. scripts/test-same-answers-pure.cjs asks one version twice, the
// second time with its clock a minute further, and fails when a field moves that is not named here.
const MOMENTS = new Map([
  ['generated_at', 'when a report was made'], ['generatedAt', 'when a report was made'], ['computed_at', 'when a kept figure was worked out'], ['computedAt', 'when a kept figure was worked out'],
  ['as_of', 'the moment figures stand for'], ['asOf', 'the moment figures stand for'], ['server_time', "the server's clock"], ['serverTime', "the server's clock"], ['now', "the server's clock"],
  ['checked_at', 'when a check ran'], ['checkedAt', 'when a check ran'], ['timestamp', "the server's clock"], ['last_seen_at', 'when a device last asked'], ['duration_ms', 'how long a check took'],
])
const HEADERS = ['content-type', 'content-disposition', 'cache-control', 'location', 'x-total-count']
const KEYS = ['id', 'key', 'session_key', 'line_id', 'code', 'receipt_number', 'return_number', 'batch_id', 'product_id', 'productId', 'customer_id', 'branch_id', 'date', 'day', 'period', 'business_date', 'label', 'value', 'name']

const scalar = (value) => value === null || typeof value !== 'object'
const kindOf = (value) => (Array.isArray(value) ? 'list' : value === null ? 'empty' : typeof value)
const isMoment = (value) => (typeof value === 'number' ? value > 1e9 || Number.isInteger(value) : typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(value))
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
    if (MOMENTS.has(name) && isMoment(before) && isMoment(after) && typeof before === typeof after) return found({ path, kind: 'moment', before, after })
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

module.exports = { MOMENTS, differences, readable, report }
