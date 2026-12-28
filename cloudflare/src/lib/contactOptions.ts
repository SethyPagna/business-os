// Multi-option contact (name/phone/email/address-or-area) parsing and
// serialization, ported from the Docker backend's src/contactOptions.ts
// (see ops/old-archive/backend/src/contactOptions.ts + its test file) and
// kept behaviorally aligned with the frontend's read-side twin,
// frontend/src/components/contacts/contactOptionUtils.ts, which is what
// actually renders/edits this JSON in the Customers/Suppliers/Delivery
// admin pages.
//
// A contact (customer/supplier/delivery contact) can have up to
// CONTACT_OPTION_LIMIT "options" -- e.g. a customer with a home address and
// a work address, each with its own optional name/phone/email. These are
// stored as a JSON array in the `address` column (or, for delivery
// contacts, describe an `area` instead of a street address -- hence the
// `mode` parameter throughout). Older rows may have a single plain string
// in that column instead of JSON, or (for CSV import) a set of
// contact_label_1/contact_name_1/... indexed columns -- every parsing path
// here normalizes all of those into the same option shape.
//
// Call-site note: importEngine.ts's classifyContacts() calls
// `buildImportedContactState(row, contactMode)` with `contactMode` as a
// plain 'address' | 'area' string (not an options object) -- that shape is
// preserved here rather than the legacy `{ mode }` options-object form, so
// this file matches the existing (already-tested) call site exactly.

export const CONTACT_OPTION_LIMIT = 3

export type ContactOptionMode = 'address' | 'area'

export type NormalizedContactOption = {
  label: string | null
  name: string | null
  phone: string | null
  email: string | null
  address: string | null
  area: string | null
}

export type ContactOptionSource = {
  label?: unknown
  name?: unknown
  phone?: unknown
  email?: unknown
  address?: unknown
  area?: unknown
  contact_person?: unknown
  [key: string]: unknown
}

export type ImportedContactState = {
  /** The row carries a whole stored set in one cell (contact_options, or an exported address cell), not single columns. */
  wholeSet: boolean
  /** What a person typed in the address (or area) column; null when it is empty or holds text of the machine. */
  place: string | null
  /** Everything the row brings, not cut: more than a contact has room for is the reader's to refuse. */
  options: NormalizedContactOption[]
  serialized: string | null
  primary: NormalizedContactOption
}

export function cleanText(value: unknown): string | null {
  const normalized = String(value ?? '').trim()
  return normalized || null
}

export function normalizeContactOption(option: ContactOptionSource = {}, mode: ContactOptionMode = 'address'): NormalizedContactOption {
  return {
    label: cleanText(option.label),
    name: cleanText(option.name),
    phone: cleanText(option.phone),
    email: mode === 'area' ? null : cleanText(option.email),
    address: mode === 'area' ? null : cleanText(option.address),
    area: mode === 'area' ? cleanText(option.area) : null,
  }
}

export function hasContactOptionData(option: ContactOptionSource | NormalizedContactOption = {}, mode: ContactOptionMode = 'address'): boolean {
  const keys = mode === 'area'
    ? (['label', 'name', 'phone', 'area'] as const)
    : (['label', 'name', 'phone', 'email', 'address'] as const)
  for (const key of keys) {
    if (cleanText((option as Record<string, unknown>)[key])) return true
  }
  return false
}

export function collectNormalizedContactOptions(entries: ContactOptionSource[] = [], mode: ContactOptionMode = 'address'): NormalizedContactOption[] {
  const options: NormalizedContactOption[] = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const option = normalizeContactOption(entry, mode)
    if (hasContactOptionData(option, mode)) {
      options.push(option)
      if (options.length >= CONTACT_OPTION_LIMIT) break
    }
  }
  return options
}

function collectLegacyContactOptions(entries: unknown[] = [], mode: ContactOptionMode = 'address'): NormalizedContactOption[] {
  const options: NormalizedContactOption[] = []
  const legacyKey = mode === 'area' ? 'area' : 'address'
  const values = Array.isArray(entries) ? entries : []
  for (let index = 0; index < values.length; index += 1) {
    const option = normalizeContactOption({
      label: index === 0 ? 'Default' : `Option ${index + 1}`,
      [legacyKey]: values[index],
    }, mode)
    if (hasContactOptionData(option, mode)) {
      options.push(option)
      if (options.length >= CONTACT_OPTION_LIMIT) break
    }
  }
  return options
}

export function parseStoredContactOptions(raw: unknown, mode: ContactOptionMode = 'address'): NormalizedContactOption[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(String(raw))
    if (Array.isArray(parsed)) {
      if (parsed.length && typeof parsed[0] === 'object' && parsed[0] !== null) {
        return collectNormalizedContactOptions(parsed as ContactOptionSource[], mode)
      }
      return collectLegacyContactOptions(parsed, mode)
    }
  } catch (_) {
    // not JSON -- fall through to the plain-string legacy case below
  }
  const legacyKey = mode === 'area' ? 'area' : 'address'
  const fallback = normalizeContactOption({ label: 'Default', [legacyKey]: raw }, mode)
  return hasContactOptionData(fallback, mode) ? [fallback] : []
}

// Every data-carrying stored option, with NO CONTACT_OPTION_LIMIT cut. parseStoredContactOptions is the display/edit read (first 3); duplicate detection
// must see what the SQL write guard sees (every element of the stored array), or a phone on a 4th+ option refuses the write with no nameable owner.
export function parseAllStoredContactOptions(raw: unknown, mode: ContactOptionMode = 'address'): NormalizedContactOption[] {
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(String(raw))
      if (Array.isArray(parsed) && parsed.length && typeof parsed[0] === 'object' && parsed[0] !== null) {
        const options: NormalizedContactOption[] = []
        for (const entry of parsed as ContactOptionSource[]) {
          if (!entry || typeof entry !== 'object') continue
          const option = normalizeContactOption(entry, mode)
          if (hasContactOptionData(option, mode)) options.push(option)
        }
        return options
      }
    } catch (_) {
      // fall through to the capped reader (plain-string / legacy shapes carry no extra option phones)
    }
  }
  return parseStoredContactOptions(raw, mode)
}

export function parseImportContactOptions(row: Record<string, unknown> = {}, mode: ContactOptionMode = 'address'): NormalizedContactOption[] {
  const valueField = mode === 'area' ? 'area' : 'address'
  const options: NormalizedContactOption[] = []
  for (let index = 1; index <= CONTACT_OPTION_LIMIT; index += 1) {
    const option = normalizeContactOption({
      label: row[`contact_label_${index}`],
      name: row[`contact_name_${index}`],
      phone: row[`contact_phone_${index}`],
      email: mode === 'area' ? null : row[`contact_email_${index}`],
      [valueField]: row[`contact_${valueField}_${index}`],
    }, mode)
    if (hasContactOptionData(option, mode)) options.push(option)
  }
  return options.slice(0, CONTACT_OPTION_LIMIT)
}

export function serializeContactOptions(options: ContactOptionSource[] = [], mode: ContactOptionMode = 'address'): string | null {
  const clean = collectNormalizedContactOptions(options, mode)
  return clean.length ? JSON.stringify(clean) : null
}

// N21: ONE definition of "what address does a human actually see" for a
// stored contact address value.
//
// customers.address holds the Contact Options JSON serialized above -- an
// array of {label,name,phone,email,address,area} -- while sales.customer_address
// was snapshotted RAW out of that column, so the sale detail, the receipt and
// the CSV export all printed the JSON itself (the owner's "[]" gibberish, and
// "[object Object]" from a reader that did String(parsed[0])). This accepts
// every shape that column has ever held -- a plain typed address, an options
// array, a legacy array of plain strings -- and returns the one line a person
// should read, or '' when there is nothing to show. It never returns machine
// text: a value that LOOKS like stored JSON but does not parse is treated as
// truncated machine text, not as an address somebody typed.
//
// This function is duplicated BYTE FOR BYTE in the other package's twin
// (cloudflare/src/lib/contactOptions.ts and
// frontend/src/components/contacts/contactOptionUtils.ts -- the two share no
// module) and the copies are compared character by character by
// frontend/tests/contactDisplayAddress.test.ts. Edit both or neither.
export function contactDisplayAddress(raw: unknown, mode: 'address' | 'area' = 'address'): string {
  const plain = (field: unknown) => (typeof field === 'string' ? field.trim() : typeof field === 'number' && Number.isFinite(field) ? String(field) : '')
  const text = plain(raw)
  if (!text) return ''
  const key = mode === 'area' ? 'area' : 'address'
  const truncatedMachineText = text.startsWith('{') || /^\[\s*(?:[{"\]]|$)/.test(text)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_) {
    return truncatedMachineText ? '' : text
  }
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const value = entry && typeof entry === 'object' ? plain((entry as Record<string, unknown>)[key]) : plain(entry)
      if (value) return value
    }
    return ''
  }
  // A bare scalar round-trips to itself (a house number like "271" parses as
  // a number and is still an address); anything object-shaped is machine text.
  if (parsed === null || typeof parsed === 'object') return ''
  return text
}

export function deliveryDisplayAddress(raw: unknown): string {
  const street = contactDisplayAddress(raw, 'address')
  if (street) return street
  // An imported address is kept as the option named "Address", in its area: that one goes before the area of any other option.
  let named: unknown[] = []
  try {
    const options: unknown = JSON.parse(String(raw))
    if (Array.isArray(options)) named = options.filter((option) => option && !option.name && !option.phone && String(option.label ?? '').trim().toLowerCase() === 'address')
  } catch (_) {
    named = []
  }
  // Read once more on its own, so that a list cut in the middle is not printed.
  return contactDisplayAddress(contactDisplayAddress(JSON.stringify(named), 'area')) || contactDisplayAddress(raw, 'area')
}

export function getPrimaryContactOption(options: ContactOptionSource[] = [], mode: ContactOptionMode = 'address'): NormalizedContactOption {
  for (const entry of Array.isArray(options) ? options : []) {
    if (hasContactOptionData(entry, mode)) return normalizeContactOption(entry, mode)
  }
  return normalizeContactOption({}, mode)
}

// The CSV row may supply contact options three ways, and they are layered
// rather than mutually exclusive:
//   1. A single contact_options JSON cell in the same shape
//      serializeContactOptions() produces (e.g. a previously-exported file
//      re-imported as-is) -- if this parses to real option data, it already
//      represents the complete set including whatever was the default, so
//      it wins outright and nothing else below is consulted.
//   2. The row's own plain name/phone/email/address(/area)/contact_person
//      columns -- these describe ONE thing: this contact's own default
//      info, same as every CSV before contact_label_N columns existed.
//      This is always the unlabeled, position-0 entry when present -- it
//      is never optional/skippable just because indexed columns are also
//      filled in.
//   3. Indexed contact_label_1/contact_name_1/contact_address_1../..._3
//      columns -- ADDITIONAL entries beyond that default (a second
//      address, a backup contact, etc.), each carrying its own label.
// Previously, any data in the indexed columns caused the plain columns to
// be dropped entirely (`importedOptions.length ? importedOptions : ...`),
// silently losing the row's own default address/phone/email and, worse,
// promoting whatever was in contact_label_1 into the primary slot -- which
// then flowed into this contact's own top-level phone/email field in
// classifyContacts (importEngine.ts), making an unrelated backup contact's
// phone number appear as if it were this contact's own. Fixed: the plain
// columns and the indexed columns are now combined, default first.
/** A delivery contact has an area; the address of its file is kept beside it as the contact option of this name. */
export const DELIVERY_ADDRESS_LABEL = 'Address'
/** As deliveryDisplayAddress finds it: an option with a person or a number of its own is somebody, not the address. */
export const isDeliveryAddressOption = (option: NormalizedContactOption): boolean => !option.name && !option.phone && String(option.label ?? '').trim().toLowerCase() === 'address'
const deliveryAddressOption = (address: string): NormalizedContactOption => normalizeContactOption({ label: DELIVERY_ADDRESS_LABEL, area: address }, 'area')
/** The address of a delivery file's row, null when the row has none or when its area says the same. */
export function importedDeliveryAddress(row: Record<string, unknown>, mode: ContactOptionMode): string | null {
  const address = mode === 'area' ? deliveryDisplayAddress(row.address) : ''
  return address && address !== cleanText(row.area) ? address : null
}

/**
 * Every option of a stored set. A delivery contact's option knows an area only, so a street that an older record holds in `address` is
 * read as the option "Address". Without room for all of them each stays inside its own option. Stored again, none is lost.
 */
function readOptionSet(text: string, mode: ContactOptionMode): NormalizedContactOption[] {
  const options = parseAllStoredContactOptions(text, mode)
  const entries = (JSON.parse(text) as unknown[]).filter((entry): entry is ContactOptionSource => Boolean(entry) && typeof entry === 'object')
  if (mode !== 'area' || !entries.length) return options
  const whole = entries.map((entry) => ({ ...normalizeContactOption(entry, mode), address: typeof entry.address === 'string' ? cleanText(entry.address) : null }))
  const streets = [...new Set(whole.map((option) => option.address))].filter((street): street is string => street != null && !options.some((option) => isDeliveryAddressOption(option) && option.area === street))
  return streets.length && options.length + streets.length > CONTACT_OPTION_LIMIT
    ? whole.filter((option) => option.address || hasContactOptionData(option, mode)) : [...options, ...streets.map(deliveryAddressOption)]
}

/**
 * A cell that can hold a stored set of options. `set`: its options. `unreadable`: text of the machine that says nothing, a list cut in
 * the middle or an empty one. Neither: what a person typed, also when it starts with a bracket ("[Shop] Street 271").
 */
export function readOptionSetCell(raw: unknown, mode: ContactOptionMode): { set?: NormalizedContactOption[]; unreadable?: true } {
  const text = cleanText(raw) ?? ''
  if (!/^[[{]/.test(text)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_) {
    return /^(?:\{|\[\s*(?:[{"\]]|$))/.test(text) ? { unreadable: true } : {}
  }
  if (Array.isArray(parsed) && parsed.some((entry) => typeof entry === 'number')) return {}
  const set = Array.isArray(parsed) ? readOptionSet(text, mode) : []
  return set.length ? { set } : { unreadable: true }
}

/**
 * The options of a saved contact: its own one, which is the first, and the others. The address of a delivery contact is never its own
 * option, also when a plain line or the option "Address" is all that is saved.
 */
export function readSavedOptions(record: { address?: unknown; area?: unknown }, mode: ContactOptionMode): { first: NormalizedContactOption | null; others: NormalizedContactOption[] } {
  const { set } = readOptionSetCell(record.address, mode)
  const [first = null, ...others] = set ?? parseAllStoredContactOptions(record.address, mode)
  if (mode !== 'area') return { first, others }
  if (!set) return { first: null, others: first?.area && first.area !== cleanText(record.area) ? [deliveryAddressOption(first.area)] : [] }
  return first && isDeliveryAddressOption(first) ? { first: null, others: [first, ...others] } : { first, others }
}

export const storeContactOptions = (options: readonly NormalizedContactOption[]): string | null => (options.length ? JSON.stringify(options) : null)

export function buildImportedContactState(source: Record<string, unknown> = {}, mode: ContactOptionMode = 'address'): ImportedContactState {
  const valueField = mode === 'area' ? 'area' : 'address'
  const placeCell = readOptionSetCell(source[valueField], mode)
  const place = placeCell.set || placeCell.unreadable ? null : cleanText(source[valueField])
  const jsonOptions = (cleanText(source.contact_options) ? readOptionSetCell(source.contact_options, mode) : placeCell).set ?? []
  const deliveryAddress = importedDeliveryAddress(source, mode)
  const addressOption = deliveryAddress ? [deliveryAddressOption(deliveryAddress)] : []

  let storedOptions: NormalizedContactOption[]
  if (jsonOptions.length) {
    storedOptions = [...jsonOptions, ...addressOption]
  } else {
    // Deliberately NOT `source.contact_person ?? source.name`: falling back
    // to the row's own top-level `name` here would echo this contact's own
    // name into what's meant to be a distinct "who to contact" field (see
    // suppliers' contact_person consumer below) on every single row, since
    // `name` is required and therefore always present -- turning a row that
    // has only indexed contact_label_N data (no plain phone/email/address
    // of its own) into a spurious, data-free "default" entry that outranks
    // the real indexed ones.
    const defaultOptionData = normalizeContactOption({
      name: source.contact_person,
      phone: source.phone,
      email: source.email,
      [valueField]: place,
    }, mode)
    // Labeled 'Default' (only once we know it actually carries data --
    // labeling an otherwise-empty option would make hasContactOptionData
    // wrongly treat it as real) to match every other place this same
    // position-0/no-explicit-label option gets displayed -- e.g.
    // parseStoredContactOptions()/collectLegacyContactOptions() above
    // already label a bare/legacy first entry 'Default'. Without this, a
    // row with only plain name/phone/email/address columns (no
    // contact_label_1 of its own -- that column is reserved for
    // *additional* entries, see parseImportContactOptions) imported as an
    // unlabeled option, which then rendered with a blank label in the
    // Customers/Suppliers UI while every other entry showed one.
    const defaultOption = hasContactOptionData(defaultOptionData, mode)
      ? { ...defaultOptionData, label: 'Default' }
      : defaultOptionData
    const additionalOptions = parseImportContactOptions(source, mode)
    // The address is never the first option: that one is the contact's own, and its area would become the contact's area.
    storedOptions = hasContactOptionData(defaultOption, mode) || (addressOption.length && !additionalOptions.length)
      ? [{ ...defaultOption, label: 'Default' }, ...additionalOptions, ...addressOption]
      : [...additionalOptions, ...addressOption]
  }
  const primary = getPrimaryContactOption(storedOptions, mode)
  return {
    wholeSet: jsonOptions.length > 0,
    place,
    options: storedOptions,
    serialized: serializeContactOptions(storedOptions, mode),
    primary,
  }
}
