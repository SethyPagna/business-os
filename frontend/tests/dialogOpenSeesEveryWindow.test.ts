// The "Old app. Not saved." bar rises above a window only when observeDialogOpen sees that window. One it does not see covers the bar,
// so no restart button can be reached. Every full-screen layer of 200 or more in src must be seen.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { observeDialogOpen } from '../src/app/useToastStack.ts'
import { SECTION_TITLE_MENU_Z } from '../src/utils/mobileNavChrome.ts'

const src = fileURLToPath(new URL('../src', import.meta.url))

let selector = ''
observeDialogOpen({ body: {}, querySelectorAll: (value: string) => { selector = value; return [] } }, undefined, () => {})
const parts = selector.split(',').map((part) => part.trim())

// Layers written as a name rather than a number.
const zFold = /--z-fold:\s*(\d+)/.exec(fs.readFileSync(path.join(src, 'components/sales/reports/reports-surface.css'), 'utf8'))?.[1]
const named: Record<string, number> = { SECTION_TITLE_MENU_Z, 'var(--z-fold)': Number(zFold) }

// Full-screen layers that may stay unseen, each with why. An entry that no longer matches anything fails the test.
const SKIPPED: Record<string, string> = {
  'components/navigation/SectionTitleMenu.tsx': 'not a window: the see-through catcher behind a menu; one tap anywhere closes it',
}

type Found = { file: string; line: number; layer: number; seen: boolean }
const found: Found[] = []

const openingOf = (node: ts.Node): ts.JsxOpeningElement | ts.JsxSelfClosingElement | null =>
  ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null

for (const file of (fs.readdirSync(src, { recursive: true }) as string[]).map((name) => name.replace(/\\/g, '/')).filter((name) => name.endsWith('.tsx'))) {
  const tree = ts.createSourceFile(file, fs.readFileSync(path.join(src, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const attribute = (element: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string): string => {
    const match = element.attributes.properties.find((property) => ts.isJsxAttribute(property) && property.name.getText(tree) === name)
    return match && ts.isJsxAttribute(match) && match.initializer ? match.initializer.getText(tree) : ''
  }
  const matches = (element: ts.JsxOpeningElement | ts.JsxSelfClosingElement): boolean => parts.some((part) => {
    if (part.startsWith('.')) return attribute(element, 'className').split(/[^\w-]+/).includes(part.slice(1))
    const exact = /^\[([\w-]+)="(.*)"\]$/.exec(part)
    assert.ok(exact, `the test cannot read the selector part ${part}`)
    return attribute(element, exact[1]) === `"${exact[2]}"`
  })
  const visit = (node: ts.Node): void => {
    const element = openingOf(node)
    if (element) {
      const className = attribute(element, 'className')
      if (/\bfixed\b/.test(className) && /\binset-0\b/.test(className)) {
        const style = attribute(element, 'style')
        const layers = [...className.matchAll(/z-\[([^\]]+)\]/g)].map((match) => match[1])
        const styled = /zIndex:\s*([^,}]+)/.exec(style)?.[1].trim().replace(/^'|'$/g, '')
        if (styled) layers.push(styled)
        const layer = Math.max(0, ...layers.map((value) => {
          const number = /^\d+$/.test(value) ? Number(value) : named[value]
          assert.ok(Number.isFinite(number), `${file}: unknown layer ${value}`)
          return number
        }))
        // Seen on the node itself, or on a child that is always drawn with it.
        const seen = matches(element) || (ts.isJsxElement(node) && node.children.some((child) => { const inner = openingOf(child); return Boolean(inner && matches(inner)) }))
        // 200 is the lowest layer the in-page bar has had; anything from there up covers it on some screen.
        if (layer >= 200) found.push({ file, line: tree.getLineAndCharacterOfPosition(element.getStart(tree)).line + 1, layer, seen })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}

assert.ok(found.length > 20, `the scan found the window layers (${found.length})`)
const unseen = found.filter((entry) => !entry.seen && !SKIPPED[entry.file]).map((entry) => `${entry.file}:${entry.line} (layer ${entry.layer})`)
assert.deepEqual(unseen, [], `windows the old-app bar cannot rise above, looked for as ${selector}`)
for (const file of Object.keys(SKIPPED)) assert.ok(found.some((entry) => entry.file === file && !entry.seen), `${file} no longer needs to be skipped`)

// Below layer 1000 too, a window with typed work must say it is one: the till's "Add customer" and "Add delivery" (layer 50).
{
  const bundle = await build({ stdin: { contents: "export { default } from './src/components/pos/QuickAddModal.tsx'", resolveDir: path.join(src, '..'), loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom'] })
  const module = { exports: {} as any }
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url))
  const html = renderToStaticMarkup(createElement(module.exports.default, { title: 'Add customer', onSave() {}, onClose() {}, formValue: {}, t: (key: string) => key }))
  const overlay = /^<div[^>]*>/.exec(html)?.[0] || ''
  assert.match(overlay, /role="dialog"/)
  assert.match(overlay, /aria-modal="true"/)
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(overlay)?.[1]
  assert.ok(labelledBy && html.includes(`id="${labelledBy}"`) && new RegExp(`id="${labelledBy}"[^>]*>Add customer<`).test(html), 'it is named by its own title')
}

console.log(`PASS every one of ${found.length} full-screen layers of 200 or more is seen (${selector})`)
