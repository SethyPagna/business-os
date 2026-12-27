import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

const source = fs.readFileSync(new URL('../src/components/shared/ExportOptionsDialog.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('ExportOptionsDialog.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let expression = ''
function visit(node: ts.Node) { if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'runExport') expression = node.initializer!.getText(ast); ts.forEachChild(node, visit) }
visit(ast); assert.ok(expression)
const compiled = ts.transpileModule(`const run = ${expression.replaceAll('import(', 'loadModule(')};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
function deferred() { let resolve!: (value?: any) => void, reject!: (reason?: any) => void; const promise = new Promise<any>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
function fixture(format: string) {
  let allowed = true, downloads = 0, closes = 0, verifications = 0, imports = 0
  const busy: boolean[] = [], errors: string[] = []
  const env: any = {
    format, selected: new Set(['id']), rows: [{ id: 1 }], columns: [{ key: 'id', label: 'ID' }], fileBaseName: 'returns', rememberKey: 'returns', title: 'Returns',
    t: (key: string) => key, tr: (_t: unknown, _key: string, fallback: string) => fallback,
    exportBusyRef: { current: false }, mountedRef: { current: true }, exportAuthorityRef: { current: () => allowed },
    beforeExportRef: { current: async () => { verifications++ } }, exportAllowed: () => env.mountedRef.current && allowed,
    setBusy: (value: boolean) => busy.push(value), notify: (message: string) => errors.push(message),
    projectExportRows: (rows: unknown) => rows, todayStr: () => '2026-10-26', saveRememberedColumns: () => {}, onClose: () => { closes++ },
    openPrintExport: () => { downloads++; return true }, loadModule: async () => { imports++; return { downloadCSV: () => { downloads++ }, downloadXLSX: () => { downloads++ } } },
  }
  const run = new Function('env', `with(env){${compiled};return run}`)(env)
  return { env, run, busy, errors, counts: () => ({ downloads, closes, verifications, imports }), deny: () => { allowed = false } }
}
for (const format of ['csv', 'xlsx', 'pdf']) {
  const f = fixture(format); await f.run(); assert.equal(f.counts().downloads, 1); assert.equal(f.counts().verifications, 1); assert.deepEqual(f.busy, [true, false])
  const failing = fixture(format); failing.env.beforeExportRef.current = async () => { throw new Error('snapshot changed') }; await failing.run(); assert.equal(failing.counts().downloads, 0); assert.deepEqual(failing.errors, ['snapshot changed']); assert.equal(failing.env.exportBusyRef.current, false)
  const delayed = fixture(format), verification = deferred(); delayed.env.beforeExportRef.current = () => verification.promise
  const first = delayed.run(); await Promise.resolve(); await Promise.resolve(); const second = delayed.run()
  delayed.deny(); verification.resolve(); await Promise.all([first, second]); assert.equal(delayed.counts().downloads, 0); assert.equal(delayed.counts().closes, 0); assert.equal(delayed.env.exportBusyRef.current, false)
  const cancel = fixture(format); cancel.env.beforeExportRef.current = async () => { const error = new Error('cancel'); error.name = 'AbortError'; throw error }; await cancel.run(); assert.equal(cancel.counts().downloads, 0); assert.deepEqual(cancel.errors, [])
}
const importing = fixture('xlsx'), moduleReady = deferred(); importing.env.loadModule = () => moduleReady.promise
const pending = importing.run(); await importing.run(); importing.deny(); moduleReady.resolve({ downloadXLSX: () => { throw new Error('must not download') } }); await pending
assert.equal(importing.counts().verifications, 0, 'revoked during lazy import does not even verify/download')
const duplicate = fixture('csv'), gate = deferred(); duplicate.env.beforeExportRef.current = () => gate.promise
const first = duplicate.run(); const second = duplicate.run(); await Promise.resolve(); gate.resolve(); await Promise.all([first, second]); assert.equal(duplicate.counts().downloads, 1); assert.equal(duplicate.counts().imports, 1)
console.log('PASS actual export-dialog callbacks: three formats, delayed imports/verification, revocation, cancellation, failure cleanup and single-flight clicks')
// The Returns page's own export (complete statements, filters, refusals) is mounted in returnsPageScreens.test.ts.
