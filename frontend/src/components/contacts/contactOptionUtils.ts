export const CONTACT_OPTION_LIMIT = 3

type PlainRecord = Record<string, unknown>
type LegacyContactField = 'address' | 'area'
type ContactOptionMode = 'address' | 'area'

type LegacyFieldOptions = {
  legacyField?: LegacyContactField
}

type ContactOptionModeOptions = {
  mode?: ContactOptionMode
}

export type ContactOption = {
  label: string
  name: string
  phone: string
  email: string
  address: string
  area: string
}

function isPlainRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringField(source: unknown, key: string): string {
  if (!isPlainRecord(source)) return ''
  return String(source[key] || '').trim()
}

export function createContactOption(overrides: Partial<ContactOption> = {}): ContactOption {
  return {
    label: '',
    name: '',
    phone: '',
    email: '',
    address: '',
    area: '',
    ...overrides,
  }
}

function normalizeOption(option: unknown = {}, { legacyField = 'address' }: LegacyFieldOptions = {}): ContactOption {
  const legacyValue = readStringField(option, legacyField)
  return {
    label: readStringField(option, 'label'),
    name: readStringField(option, 'name'),
    phone: readStringField(option, 'phone'),
    email: readStringField(option, 'email'),
    address: readStringField(option, 'address') || (legacyField === 'address' ? legacyValue : ''),
    area: readStringField(option, 'area') || (legacyField === 'area' ? legacyValue : ''),
  }
}

export function limitContactOptions<T>(options: readonly T[] | null | undefined = []): T[] {
  return (Array.isArray(options) ? options : []).slice(0, CONTACT_OPTION_LIMIT)
}

export function parseStoredContactOptions(raw: unknown, { legacyField = 'address' }: LegacyFieldOptions = {}): ContactOption[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(String(raw))
    if (Array.isArray(parsed)) {
      if (!parsed.length) return []
      if (isPlainRecord(parsed[0])) {
        return limitContactOptions(parsed.map((option) => normalizeOption(option, { legacyField }))).filter(hasContactOptionData)
      }
      return limitContactOptions(parsed.map((value, index) => normalizeOption({
        label: index === 0 ? 'Default' : `Option ${index + 1}`,
        [legacyField]: String(value || ''),
      }, { legacyField }))).filter(hasContactOptionData)
    }
  } catch (_) {}
  return limitContactOptions([normalizeOption({
    label: 'Default',
    [legacyField]: String(raw),
  }, { legacyField })]).filter(hasContactOptionData)
}

export function hasContactOptionData(option: unknown = {}): boolean {
  return [
    readStringField(option, 'label'),
    readStringField(option, 'name'),
    readStringField(option, 'phone'),
    readStringField(option, 'email'),
    readStringField(option, 'address'),
    readStringField(option, 'area'),
  ].some((value) => String(value || '').trim())
}

export function serializeContactOptions(options: readonly unknown[] = []): string | null {
  const clean = limitContactOptions(options)
    .map((option) => normalizeOption(option))
    .filter(hasContactOptionData)
  return clean.length ? JSON.stringify(clean) : null
}

export function buildContactOptionSummary(options: readonly unknown[] = [], { mode = 'address' }: ContactOptionModeOptions = {}): string {
  const key = mode === 'area' ? 'area' : 'address'
  const cleanOptions = limitContactOptions(options).map((option) => normalizeOption(option))
  if (!cleanOptions.length) return '-'
  return cleanOptions.map((option, index) => {
    const parts = [option.name, option.phone, option.email, option[key]].filter(Boolean)
    return `#${index + 1} ${option.label ? `(${option.label}) ` : ''}${parts.join(' | ') || '-'}`
  }).join('\n')
}

export function parseContactOptionsFromImportRow(row: PlainRecord = {}, { mode = 'address' }: ContactOptionModeOptions = {}): ContactOption[] {
  const options: ContactOption[] = []
  const valueField = mode === 'area' ? 'area' : 'address'
  for (let index = 1; index <= CONTACT_OPTION_LIMIT; index += 1) {
    const option = createContactOption({
      label: readStringField(row, `contact_label_${index}`),
      name: readStringField(row, `contact_name_${index}`),
      phone: readStringField(row, `contact_phone_${index}`),
      email: mode === 'area' ? '' : readStringField(row, `contact_email_${index}`),
      [valueField]: readStringField(row, `contact_${valueField}_${index}`),
    })
    if (hasContactOptionData(option)) options.push(option)
  }
  return limitContactOptions(options)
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

export function deliveryOptionHint(option: { phone?: unknown; address?: unknown; area?: unknown }): string {
  const phone = typeof option.phone === 'string' ? option.phone.trim() : ''
  return phone || deliveryDisplayAddress(option.address) || deliveryDisplayAddress(option.area)
}

export function getPrimaryContactOption(options: readonly unknown[] = [], { fallback = {} }: { fallback?: Partial<ContactOption> } = {}): ContactOption {
  const first = limitContactOptions(options).find(hasContactOptionData)
  if (first) return normalizeOption(first)
  return createContactOption(fallback)
}
