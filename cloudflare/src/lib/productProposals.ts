// Stored proposals for missing details (owner A277): an analysis of one shop's own products, loaded by an administrator from a JSON
// file. Private data of that shop: one object in its own R2 bucket, outside `uploads/`, so no public route serves it, and no table.
import type { getDb } from './db'

type Db = ReturnType<typeof getDb>

export const PROPOSALS_KEY = 'private/product-proposals.json'
export const PROPOSALS_MAX_LINES = 5000
export const PROPOSALS_MAX_BYTES = 1024 * 1024
const MAX_TEXT = 200

export type FillLine = {
  id: number
  brand?: string; brand_sure?: boolean; brand_new?: boolean
  category?: string; category_sure?: boolean
  unit?: string; unit_sure?: boolean
  note?: string
}
/** [product id, old category name, new name, 'sure' | 'unsure', note] */
export type NameLine = [number, string, string, 'sure' | 'unsure', string]
export type StoredProposals = { fill: FillLine[]; names: NameLine[] }
export type ProposalsFile = { kind: 'fill'; lines: FillLine[] } | { kind: 'names'; lines: NameLine[] }

export class ProposalsError extends Error {
  readonly statusCode = 400
  constructor(readonly code: 'proposals_invalid' | 'proposals_too_many' | 'proposals_unknown_products', message: string) {
    super(message)
    this.name = 'ProposalsError'
  }
}

const invalid = (): ProposalsError => new ProposalsError('proposals_invalid', 'This file is not a proposals file')

const TEXT_FIELDS = ['brand', 'category', 'unit'] as const
const FLAG_FIELDS = ['brand_sure', 'brand_new', 'category_sure', 'unit_sure'] as const
const FILL_KEYS = new Set<string>(['id', 'note', ...TEXT_FIELDS, ...FLAG_FIELDS])

const isId = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= MAX_TEXT && !value.includes('||')
const isNote = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT

function fillLine(entry: unknown): FillLine {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
  const line = entry as Record<string, unknown>
  if (Object.keys(line).some((key) => !FILL_KEYS.has(key)) || !isId(line.id)) throw invalid()
  if (TEXT_FIELDS.some((key) => line[key] !== undefined && !isText(line[key]))) throw invalid()
  if (FLAG_FIELDS.some((key) => line[key] !== undefined && typeof line[key] !== 'boolean')) throw invalid()
  if (line.note !== undefined && !isNote(line.note)) throw invalid()
  return line as FillLine
}

function nameLine(entry: unknown): NameLine {
  if (!Array.isArray(entry) || entry.length !== 5) throw invalid()
  const [id, saved, to, sure, note] = entry
  // The old name is as the shop saved it, which can carry a space at its end; names are compared without it.
  const from = typeof saved === 'string' ? saved.trim() : saved
  if (!isId(id) || !isText(from) || !isText(to) || (sure !== 'sure' && sure !== 'unsure') || !isNote(note)) throw invalid()
  return [id, from, to, sure, note]
}

/** The two forms of the file: a list of objects (missing values) or a list of five-part rows (category names). */
export function parseProposalsFile(body: unknown): ProposalsFile {
  if (!Array.isArray(body) || !body.length) throw invalid()
  if (body.length > PROPOSALS_MAX_LINES) throw new ProposalsError('proposals_too_many', 'At most 5,000 lines')
  const names = Array.isArray(body[0])
  const lines = body.map((entry) => (names ? nameLine(entry) : fillLine(entry)))
  const ids = new Set(lines.map((line) => (Array.isArray(line) ? line[0] : line.id)))
  if (ids.size !== lines.length) throw invalid()
  return names ? { kind: 'names', lines: lines as NameLine[] } : { kind: 'fill', lines: lines as FillLine[] }
}

export async function assertKnownProducts(db: Db, file: ProposalsFile): Promise<void> {
  const ids = file.kind === 'names' ? file.lines.map((line) => line[0]) : file.lines.map((line) => line.id)
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM json_each(@ids) j JOIN products p ON p.id = j.value`).get<{ n: number }>({ ids: JSON.stringify(ids) })
  const unknown = ids.length - Number(row?.n || 0)
  if (unknown > 0) throw new ProposalsError('proposals_unknown_products', `${unknown} lines name a product this shop does not have`)
}

/** The stored file's version, so a cached page list is not reused after a load or a removal. '' when there is none. */
export async function proposalsVersion(bucket: R2Bucket | undefined): Promise<string> {
  return (await bucket?.head(PROPOSALS_KEY))?.etag ?? ''
}

export async function readProposals(bucket: R2Bucket | undefined): Promise<StoredProposals | null> {
  const object = await bucket?.get(PROPOSALS_KEY)
  if (!object) return null
  try {
    const stored = JSON.parse(await object.text()) as Partial<StoredProposals>
    return { fill: Array.isArray(stored.fill) ? stored.fill : [], names: Array.isArray(stored.names) ? stored.names : [] }
  } catch {
    return null
  }
}

/** A file replaces the stored lines of its own kind and leaves the other kind as it is. */
export async function saveProposals(bucket: R2Bucket, file: ProposalsFile): Promise<{ fill: number; names: number }> {
  const stored = await readProposals(bucket) ?? { fill: [], names: [] }
  const next: StoredProposals = file.kind === 'fill' ? { ...stored, fill: file.lines } : { ...stored, names: file.lines }
  await bucket.put(PROPOSALS_KEY, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } })
  return { fill: next.fill.length, names: next.names.length }
}

export async function removeProposals(bucket: R2Bucket): Promise<void> {
  await bucket.delete(PROPOSALS_KEY)
}
