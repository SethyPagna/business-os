// The till's typed search waits 350 ms of quiet before it asks the server; a scanned code does not wait; clearing the box drops the request still waiting.
// Mounts the REAL React runtime with the REAL useDebouncedValue.ts and posSearchDebounce.ts, in the hook order POS.tsx uses, and records the searches the fetch effect would send.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useDebouncedValue } from '../src/utils/useDebouncedValue.ts'
import { POS_SEARCH_DEBOUNCE_MS, posSearchDebounceMs } from '../src/utils/posSearchDebounce.ts'
import { productSearchDelay, SHORT_TEXT_DELAY_MS } from '../src/utils/productSearchDelay.ts'
import { isProductSearchTooShort } from '../src/api/productSearchIndex.ts'

const g = globalThis as any
g.IS_REACT_ACT_ENVIRONMENT = false
g.window = g
g.addEventListener = () => {}
g.removeEventListener = () => {}
const doc: any = { nodeType: 9, addEventListener() {}, removeEventListener() {}, activeElement: null, defaultView: g }
g.document = doc
g.HTMLIFrameElement = class {}
const container: any = {
  nodeType: 1, tagName: 'DIV', nodeName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: doc,
  addEventListener() {}, removeEventListener() {}, removeChild() {}, appendChild() {}, firstChild: null, lastChild: null,
}

const requests: string[] = []
let setSearchOut: (v: string) => void = () => {}
let pendingScanOut: { current: string | null } = { current: null }

function Till() {
  const [search, setSearch] = useState('')
  const pendingScanRef = useRef<string | null>(null)
  setSearchOut = setSearch
  pendingScanOut = pendingScanRef
  const debounced = useDebouncedValue(search, posSearchDebounceMs(search, pendingScanRef.current))
  const lastRef = useRef('')
  const sent = useMemo(() => {
    if (isProductSearchTooShort(debounced)) return lastRef.current
    lastRef.current = debounced
    return debounced
  }, [debounced])
  useEffect(() => { requests.push(sent) }, [sent])
  return null
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const take = () => requests.splice(0)
const type = (value: string) => { pendingScanOut.current = null; setSearchOut(value) }

assert.equal(POS_SEARCH_DEBOUNCE_MS, 350)
assert.equal(posSearchDebounceMs('lip', null), 350, 'typed text waits')
for (const text of ['s', 'se', 'la ro', ' se ', 'ស្']) assert.equal(posSearchDebounceMs(text, null), SHORT_TEXT_DELAY_MS, `"${text}": a word still being typed waits longer`)
for (const text of ['', 'ser', 'la roche', 'se cream', '12', 'a1', '3ce']) assert.equal(productSearchDelay(text, 200), 200, `"${text}" waits as usual`)
assert.equal(productSearchDelay('se', 1000), 1000, 'never shorter than the page waits')
assert.equal(posSearchDebounceMs('A1', 'A1'), 0, 'a short scanned code does not wait')
for (const page of ['products/Products', 'products/ProductsImageOnlyView', 'inventory/Inventory', 'inventory/FastStockInModal', 'branches/TransferModal', 'promotions/PromotionsPage', 'sales/SaleDetailModal']) {
  assert.match(readFileSync(new URL(`../src/components/${page}.tsx`, import.meta.url), 'utf8'), /productSearchDelay\((search|text|query), /, `${page} asks the server for a short text only after the longer pause`)
}
assert.equal(posSearchDebounceMs('6001234567890', '6001234567890'), 0, 'a scanned code does not wait')
assert.equal(posSearchDebounceMs('600123456789', '6001234567890'), 350, 'text edited after a scan waits again')

const root = createRoot(container)
root.render(React.createElement(Till))
await wait(100)
take()

// five characters 100 ms apart, then quiet: one request, only after 350 ms
for (const value of ['l', 'li', 'lip', 'lips', 'lipst']) { type(value); await wait(100) }
await wait(150)
assert.deepEqual(take(), [], 'nothing is sent while the quiet is shorter than 350 ms')
await wait(200)
assert.deepEqual(take(), ['lipst'], 'five keystrokes, then 350 ms of quiet, send one search for the final text')

// a scan burst: the code is searched at once
pendingScanOut.current = '6001234567890'
setSearchOut('6001234567890')
await wait(80)
assert.deepEqual(take(), ['6001234567890'], 'a scanned code is searched without waiting')

// clearing the box cancels the request that was still waiting
type('ab'); await wait(100)
type('abc'); await wait(100)
type('')
await wait(600)
const afterClear = take()
assert.ok(!afterClear.includes('ab') && !afterClear.includes('abc'), `a cleared box never sends the text it held (saw ${JSON.stringify(afterClear)})`)
assert.deepEqual(afterClear, [''], 'the cleared box reads once, with no text')
root.unmount()

const pos = readFileSync(resolve(fileURLToPath(new URL('.', import.meta.url)), '../src/components/pos/POS.tsx'), 'utf8')
assert.match(pos, /useDebouncedValue\(search, posSearchDebounceMs\(search, pendingScanRef\.current\)\)/, 'the till debounces its search through posSearchDebounceMs')
assert.doesNotMatch(pos, /useDebouncedValue\(search, 180\)/)
console.log('posSearchDebounce: ok')
process.exit(0)
