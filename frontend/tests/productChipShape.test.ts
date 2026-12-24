// A chip in a product's row or card is a rectangle with 4px corners (owner, 24 Dec 2026).
// Number badges that are a circle stay round.
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (name: string) => fs.readFileSync(new URL(`../src/components/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const products = read('products/Products.tsx')
const list = read('products/surfaces/ProductsListSurface.tsx')
const parts = read('products/surfaces/ProductRowParts.tsx')
const twin = read('products/UnmergedTwinTag.tsx')
const resolver = read('products/DuplicateResolverControl.tsx')

const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `cannot find ${from} .. ${to}`)
  return source.slice(start, end)
}
const rectangle = (classText: string, what: string) => {
  assert.doesNotMatch(classText, /rounded-full/, `${what} is not a pill`)
  assert.match(classText, /(^|[\s"'`])rounded($|[\s"'`])/, `${what} has 4px corners`)
}
const lineWith = (source: string, marker: string) => {
  const lines = source.split('\n').filter((line) => line.includes(marker))
  assert.ok(lines.length, `cannot find ${marker}`)
  return lines
}

const metaPill = between(products, 'const renderMetaPill = useCallback', '// Both of these used to be plain functions')
const pillClasses = lineWith(metaPill, '${widthClass}')
assert.equal(pillClasses.length, 2, 'both the coloured and the plain pill')
pillClasses.forEach((line) => rectangle(line, 'code / brand / category / supplier chip'))

rectangle(lineWith(between(products, 'const renderUnitChip = useCallback', 'const openLightbox'), 'inline-flex shrink-0 whitespace-nowrap')[0], 'unit chip')

const card = between(products, 'function ProductMobileCardComponent', 'const ProductMobileCard = memo')
rectangle(lineWith(card, 'font-mono text-[10px] tracking-tight')[0], 'phone card code chip')
rectangle(lineWith(card, 'inline-block max-w-[4.5rem] detail-scroll-text')[0], 'phone card brand chip')
rectangle(lineWith(card, 'data-product-branch-summary')[0], 'phone card branch stock chip')
assert.match(card, /const countBadge = batchCount > 0 \?[\s\S]{0,120}className="[^"]*rounded-full bg-amber-100/,'the yellow count badge stays round')

lineWith(list, 'key={`${group.key}-${part}`}').forEach((line) => rectangle(line, 'table group chip'))
lineWith(list, 'key={`${group.key}-mobile-${part}`}').forEach((line) => rectangle(line, 'phone group chip'))
const placeholders = lineWith(list, 'h-5 w-16')
assert.equal(placeholders.length, 2)
placeholders.forEach((line) => rectangle(line, 'chip loading placeholder'))

lineWith(parts, 'bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold').forEach((line) => rectangle(line, 'promotion chip'))
rectangle(lineWith(parts, 'bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700')[0], 'received-date chip')
rectangle(lineWith(parts, 'bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600')[0], 'the "+N more" chip')
rectangle(lineWith(twin, 'bg-amber-100')[0], 'Duplicate tag')
rectangle(lineWith(resolver, 'bg-amber-100 px-1.5 py-0.5')[0], 'Duplicate resolver badge')

rectangle(lineWith(products, 'gap-0.5 rounded')[0], '"N hidden" tag on a group header')
rectangle(lineWith(read('products/TaggedStockRows.tsx'), 'bg-orange-100')[0], 'held-stock tag')
const photoStock = read('products/ProductsImageOnlyView.tsx').split('\n').filter((line) => line.includes('ring-1 ${stockTone}') || line.includes('ring-1 ${tone}`}>{qty'))
assert.equal(photoStock.length, 2)
photoStock.forEach((line) => rectangle(line, 'photo view stock chip'))

console.log('PASS productChipShape')
