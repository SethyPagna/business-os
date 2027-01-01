import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const frontend = fileURLToPath(new URL('..', import.meta.url))
const repository = path.dirname(frontend)
const pkg = JSON.parse(fs.readFileSync(path.join(frontend, 'package.json'), 'utf8'))
const command = 'node ../ops/scripts/frontend/verify-built-startup.mjs'
assert.equal(pkg.scripts.postbuild, command, 'normal npm build must verify the newly emitted bundle')
assert.equal(pkg.scripts['verify:built-startup'], command)

// Execute the existing validator unchanged. Its source/config checks use the
// real repository; its emitted graph is disposable and independent of dist.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-built-startup-'))
const fixtureFrontend = path.join(fixture, 'frontend')
const links: string[] = []
try {
  fs.mkdirSync(path.join(fixtureFrontend, 'tests'), { recursive: true })
  fs.mkdirSync(path.join(fixture, 'ops/scripts/frontend'), { recursive: true })
  for (const name of ['src', 'build', 'node_modules']) {
    const link = path.join(fixtureFrontend, name)
    fs.symlinkSync(path.join(frontend, name), link, process.platform === 'win32' ? 'junction' : 'dir')
    links.push(link)
  }
  fs.copyFileSync(path.join(frontend, 'vite.config.ts'), path.join(fixtureFrontend, 'vite.config.ts'))
  fs.copyFileSync(path.join(frontend, 'tests/chunkBoundaryPolicy.test.ts'), path.join(fixtureFrontend, 'tests/chunkBoundaryPolicy.test.ts'))
  const script = path.join(fixture, 'ops/scripts/frontend/verify-built-startup.mjs')
  fs.copyFileSync(path.join(repository, 'ops/scripts/frontend/verify-built-startup.mjs'), script)
  fs.writeFileSync(path.join(fixtureFrontend, 'package.json'), JSON.stringify({ type: 'module', scripts: {
    build: 'node -e "process.exit(0)"', postbuild: pkg.scripts.postbuild,
  } }))
  const verify = () => spawnSync(process.execPath, [script], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 180_000 })
  const missing = verify()
  assert.notEqual(missing.status, 0, 'missing dist must fail, never silently skip')
  assert.match(missing.stdout + missing.stderr, /ENOENT/)
  const assets = path.join(fixtureFrontend, 'dist/assets')
  fs.mkdirSync(assets, { recursive: true })
  // The till, sales and report pages are closure-checked too (6.0.880), and the barcode decode worker must exist (6.0.935).
  const staticChecked = ['POS', 'Dashboard', 'SaleDetailModal', 'Receipt', 'InventoryChecksPage', 'ReportsHub', 'CancelSaleModal', 'ExportModal', 'FeesPage', 'AddressPresetPicker', 'Sales', 'barcodeDecode.worker']
  // 6.0.1171: the Website Editor is a lazy chunk reached only from the catalog route, and Receipt Settings must not pull either one
  // (a shared icon once folded into catalog-editor and dragged the editor into /receipt-settings), so the graph needs all three.
  const editorChunks = ['catalog', 'catalog-editor', 'ReceiptSettings']
  for (const entry of ['index', 'auth-login', 'catalog-public', 'catalog-products', 'catalog-secondary-tabs', ...editorChunks, ...staticChecked]) {
    fs.writeFileSync(path.join(assets, `${entry}-12345678.js`), 'export const value = 1;')
  }
  // The Expenses transport chunk and the pages that must NOT load it (E1-F): only the Expenses page imports it here.
  for (const entry of ['fees-api', 'inventory-checks-api', 'Returns', 'EditReturnModal', 'ReturnsBulkActionModal', 'app-api-methods']) {
    fs.writeFileSync(path.join(assets, `${entry}-12345678.js`), 'export const value = 1;')
  }
  fs.writeFileSync(path.join(assets, 'FeesPage-12345678.js'), 'import "./fees-api-12345678.js"; export const value = 1;')
  // Two windows that a page loads only when somebody opens them, and the pages checked for that.
  for (const entry of ['file-picker-modal', 'user-profile-modal', 'Products', 'Inventory', 'Branches', 'Contacts']) {
    fs.writeFileSync(path.join(assets, `${entry}-12345678.js`), 'export const value = 1;')
  }
  // The validator also checks the language packs (I6-1): JSON text behind a
  // default export, and the early Khmer preload naming an emitted chunk.
  for (const language of ['en', 'km']) {
    fs.writeFileSync(path.join(assets, `lang-${language}-12345678.js`), 'const e=JSON.parse(`{}`);export{e as default};')
  }
  fs.writeFileSync(path.join(fixtureFrontend, 'dist/index.html'), [
    'var preloads = {"public":["/assets/catalog-public-12345678.js"]};',
    'var languagePacks = {"km":"assets/lang-km-12345678.js"};',
  ].join('\n'))
  fs.writeFileSync(path.join(assets, 'fixture.woff2'), '')
  fs.writeFileSync(path.join(assets, 'fixture.css'), [400, 500, 600].map(weight => `@font-face{font-family:Noto Sans Khmer;font-weight:${weight};src:url(/assets/fixture.woff2)}`).join('\n'))
  const valid = verify()
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)
  assert.match(valid.stdout, /emitted static chunk graph: 34 chunks, zero cycles/)
  // A till page that statically imports SheetJS must fail the gate.
  fs.writeFileSync(path.join(assets, 'vendor-xlsx-12345678.js'), 'export const xlsx = 1;')
  fs.writeFileSync(path.join(assets, 'POS-12345678.js'), 'import { xlsx } from "./vendor-xlsx-12345678.js"; export const value = xlsx;')
  const xlsxOnTill = verify()
  assert.notEqual(xlsxOnTill.status, 0)
  assert.match(xlsxOnTill.stdout + xlsxOnTill.stderr, /POS statically pulls vendor-xlsx/)
  fs.writeFileSync(path.join(assets, 'POS-12345678.js'), 'export const value = 1;')
  fs.rmSync(path.join(assets, 'vendor-xlsx-12345678.js'))
  // A page that runs no fees code must not load the Expenses transport: Returns importing it fails the gate.
  fs.writeFileSync(path.join(assets, 'Returns-12345678.js'), 'import "./fees-api-12345678.js"; export const value = 1;')
  const feesOnReturns = verify()
  assert.notEqual(feesOnReturns.status, 0)
  assert.match(feesOnReturns.stdout + feesOnReturns.stderr, /only chunks that use fees code may statically import fees-api/)
  fs.writeFileSync(path.join(assets, 'Returns-12345678.js'), 'export const value = 1;')
  // The lazy editor stays lazy. Three ways it can stop being lazy, each its own failure: any chunk but the catalog route importing the
  // editor, Receipt Settings reaching the catalog page (and so the editor behind it), and Receipt Settings reaching the page alone.
  const write = (name: string, source: string) => fs.writeFileSync(path.join(assets, name + '-12345678.js'), source)
  const failure = (result: ReturnType<typeof verify>, pattern: RegExp) => {
    assert.notEqual(result.status, 0)
    assert.match(result.stdout + result.stderr, pattern)
  }
  // The file picker comes with nobody but the import windows; the profile window not with these pages, not even through another file.
  write('Contacts', 'import { value } from "./file-picker-modal-12345678.js"; export const contacts = value;')
  failure(verify(), /only the import windows may load the file picker up front/)
  write('Contacts', 'export const value = 1;')
  write('ContactImportModal', 'import { value } from "./file-picker-modal-12345678.js"; export const picker = value;')
  assert.equal(verify().status, 0, 'the import window draws the picker itself')
  write('app-api-methods', 'import { value } from "./user-profile-modal-12345678.js"; export const methods = value;')
  write('Branches', 'import { methods } from "./app-api-methods-12345678.js"; export const branches = methods;')
  failure(verify(), /Branches must not load the profile window up front/)
  write('app-api-methods', 'export const value = 1;')
  write('Branches', 'export const value = 1;')
  fs.rmSync(path.join(assets, 'ContactImportModal-12345678.js'))
  write('ReceiptSettings', 'import { value } from "./catalog-editor-12345678.js"; export const settings = value;')
  failure(verify(), /only the catalog route may statically import catalog-editor/)
  write('ReceiptSettings', 'export const value = 1;')
  write('Sales', 'import { value } from "./catalog-editor-12345678.js"; export const sales = value;')
  failure(verify(), /only the catalog route may statically import catalog-editor/)
  write('Sales', 'export const value = 1;')
  // The catalog route importing the editor is the one allowed edge, and it must pass.
  write('catalog', 'import { value } from "./catalog-editor-12345678.js"; export const catalog = value;')
  const catalogImportsEditor = verify()
  assert.equal(catalogImportsEditor.status, 0, catalogImportsEditor.stdout + catalogImportsEditor.stderr)
  // Receipt Settings reaching the allowed edge through the catalog page pulls the editor with it.
  write('ReceiptSettings', 'import { catalog } from "./catalog-12345678.js"; export const settings = catalog;')
  failure(verify(), /ReceiptSettings statically pulls catalog-editor/)
  write('catalog', 'export const value = 1;')
  failure(verify(), /ReceiptSettings statically pulls catalog\b(?!-)/)
  write('ReceiptSettings', 'export const value = 1;')
  // A decode worker that imports another chunk is no longer self-contained.
  fs.writeFileSync(path.join(assets, 'barcodeDecode.worker-12345678.js'), 'import "./vendor-12345678.js"; export const value = 1;')
  const workerImport = verify()
  assert.notEqual(workerImport.status, 0)
  assert.match(workerImport.stdout + workerImport.stderr, /decode worker must be self-contained/)
  fs.writeFileSync(path.join(assets, 'barcodeDecode.worker-12345678.js'), 'export const value = 1;')
  // The worker asset is required: without it the scanner has no decoder.
  fs.rmSync(path.join(assets, 'barcodeDecode.worker-12345678.js'))
  const noWorker = verify()
  assert.notEqual(noWorker.status, 0)
  assert.match(noWorker.stdout + noWorker.stderr, /missing the barcode decode worker asset/)
  fs.writeFileSync(path.join(assets, 'barcodeDecode.worker-12345678.js'), 'export const value = 1;')
  fs.writeFileSync(path.join(assets, 'cycle-a.js'), 'export { value } from "./cycle-b.js";')
  fs.writeFileSync(path.join(assets, 'cycle-b.js'), 'export { value } from "./cycle-a.js";')
  const cyclic = verify()
  assert.notEqual(cyclic.status, 0)
  assert.match(cyclic.stdout + cyclic.stderr, /static chunk cycle:/)
  // Exercise npm's actual lifecycle, not just a source assertion about wiring.
  const build = spawnSync('npm run build', { cwd: fixtureFrontend, shell: true, encoding: 'utf8', timeout: 180_000 })
  assert.notEqual(build.status, 0, 'a successful build command plus failing postbuild must fail npm build')
  assert.match(build.stdout + build.stderr, /static chunk cycle:/)
} finally {
  // Remove junctions themselves before deleting the private temporary fixture.
  for (const link of links) fs.unlinkSync(link)
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
}
console.log('PASS actual emitted validator, missing-dist refusal, cycle rejection and npm postbuild failure propagation')
