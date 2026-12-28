import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { createClientRequestId } from '../src/api/requestIds.ts'

// The Add variant form's own save handler, run over several presses: the server can refuse a repeat only if the
// presses carry one request id.
const source = readFileSync(new URL('../src/components/products/forms/VariantFormModal.tsx', import.meta.url), 'utf8')
const tree = ts.createSourceFile('VariantFormModal.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let handler = ''
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'handleSave') handler = node.initializer!.getText(tree)
  ts.forEachChild(node, visit)
}
visit(tree)
assert.ok(handler, 'VariantFormModal handleSave')
assert.match(source, /const requestIdRef = useRef\(''\)/, 'the id lives as long as the open form')
const javascript = ts.transpileModule(`const save = ${handler}; return save;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

const sent: string[] = []
let answer: () => Promise<unknown> = async () => ({ success: true, id: 1 })
const scope = {
  saving: false, saveInFlightRef: { current: false }, requestIdRef: { current: '' },
  beginSingleAction: () => true, finishSingleAction: () => {}, setErr: () => {}, setSaving: () => {}, tr: (_key: string, text: string) => text,
  canEditCosts: false, isValidCostInput: () => true, user: { id: 1, name: 'admin' }, parent: { name: 'Serum' },
  form: { name: 'Serum', stock_quantity: '5' }, createClientRequestId,
  runVariantMutation: (loader: () => Promise<unknown>) => loader(),
  getProductVariantApi: () => ({ createProductVariant: (body: { client_request_id: string }) => { sent.push(body.client_request_id); return answer() } }),
  seesSupplier: true, omitUnauthorizedCatalogCosts: (value: unknown) => value, normalizePriceValue: Number, parseNumericInput: Number,
  costInputToPayload: () => null, notify: () => {}, onDone: () => {}, extractHistoryResultId: () => 1, rielFor: () => 0, wholesaleRiel: () => 0,
  getErrorMessage: () => 'failed',
}
const save = new Function(...Object.keys(scope), javascript)(...Object.values(scope)) as () => Promise<void>

answer = async () => { throw new Error('answer lost') }
await save()
answer = async () => ({ success: false, error: 'refused' })
await save()
answer = async () => ({ success: true, id: 1 })
await save()
assert.equal(new Set(sent).size, 1, `one id over every press until it saves: ${sent.join(', ')}`)
assert.match(sent[0], /^variant_[A-Za-z0-9_-]{8,}$/)
await save()
assert.equal(sent.length, 4)
assert.notEqual(sent[3], sent[0], 'a new id after a success')

// A move without an id is refused by the Worker, so the transport sends one.
const transport = readFileSync(new URL('../src/api/inventoryWriteTransport.ts', import.meta.url), 'utf8')
const moveRow = transport.slice(transport.indexOf('export function moveStockRow'), transport.indexOf('export function saveInventoryReasons'))
assert.match(moveRow, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'move-row'\)/)
assert.match(moveRow, /apiFetch\('POST', '\/api\/inventory\/move-row', body\)/)

console.log('PASS stock repeat request ids')
