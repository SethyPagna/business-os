// The Notifications filter chips: one per kind of alert, under its real name (owner, 24 Dec 2026).
// Kinds come from cloudflare/src/routes/notifications.ts, plus `import_job`, which the panel builds itself.

export type NotificationKindChip = {
  id: string
  /** The one section whose rows carry this kind, so choosing it loads no other. */
  section: string
  kinds: string[]
  /** Language-pack key, or a sale status whose name comes from the status badges. */
  labelKey?: string
  saleStatus?: 'awaiting_payment' | 'awaiting_delivery'
  fallbackEn: string
  fallbackKm: string
}

export const NOTIFICATION_KIND_CHIPS: NotificationKindChip[] = [
  { id: 'device_pending', section: 'security', kinds: ['security_device_pending'], labelKey: 'device_replace_new', fallbackEn: 'New device', fallbackKm: 'ឧបករណ៍ថ្មី' },
  { id: 'device_country', section: 'security', kinds: ['security_device_new_country'], labelKey: 'notification_kind_new_country', fallbackEn: 'New country', fallbackKm: 'ប្រទេសថ្មី' },
  { id: 'out_of_stock', section: 'inventory', kinds: ['inventory_out_of_stock'], labelKey: 'out_of_stock', fallbackEn: 'No Stock', fallbackKm: 'អស់ស្តុក' },
  { id: 'low_stock', section: 'inventory', kinds: ['inventory_low_stock'], labelKey: 'low_stock', fallbackEn: 'Low Stock', fallbackKm: 'ស្តុកទាប' },
  { id: 'expired', section: 'expiry', kinds: ['product_expired'], labelKey: 'expired', fallbackEn: 'Expired', fallbackKm: 'ផុតកំណត់' },
  { id: 'expiring', section: 'expiry', kinds: ['product_expiring'], labelKey: 'expiring_soon', fallbackEn: 'Expiring soon', fallbackKm: 'ជិតផុតកំណត់' },
  { id: 'expiry_check', section: 'expiry', kinds: ['product_expiry_check'], labelKey: 'check_this_date', fallbackEn: 'Check this date', fallbackKm: 'សូមពិនិត្យកាលបរិច្ឆេទនេះ' },
  { id: 'not_paid', section: 'sales', kinds: ['sales_awaiting_payment'], saleStatus: 'awaiting_payment', fallbackEn: 'Not Paid', fallbackKm: 'ប្រាក់ជំពាក់' },
  { id: 'awaiting_delivery', section: 'sales', kinds: ['sales_awaiting_delivery'], saleStatus: 'awaiting_delivery', fallbackEn: 'Awaiting Delivery', fallbackKm: 'រង់ចាំការដឹកជញ្ជូន' },
  { id: 'loyalty', section: 'loyalty', kinds: ['loyalty_points_balance'], labelKey: 'loyalty_points', fallbackEn: 'Loyalty Points', fallbackKm: 'ពិន្ទុសមាជិក' },
  { id: 'portal_review', section: 'portal', kinds: ['portal_pending_review'], labelKey: 'sharePending', fallbackEn: 'Pending review', fallbackKm: 'កំពុងរង់ចាំពិនិត្យ' },
  { id: 'imports', section: 'imports', kinds: ['import_warnings', 'import_job'], labelKey: 'imports', fallbackEn: 'Imports', fallbackKm: 'ការនាំចូល' },
  { id: 'backup_missing', section: 'system', kinds: ['system_backup_missing'], labelKey: 'notification_backup_missing', fallbackEn: 'Nightly backup missing', fallbackKm: 'ខ្វះការបម្រុងទុកពេលយប់' },
  { id: 'offsite_off',section: 'system', kinds: ['system_drive_sync_connect'], labelKey: 'notification_drive_off', fallbackEn: 'Drive backup off', fallbackKm: 'ការបម្រុងទុក Drive បិទ' },
  { id: 'offsite_paused',section: 'system', kinds: ['system_drive_sync_disabled'], labelKey: 'notification_drive_sync_off', fallbackEn: 'Drive sync off', fallbackKm: 'Drive sync បិទ' },
  { id: 'supplier_overdue', section: 'supplier_credit', kinds: ['supplier_credit_overdue'], labelKey: 'notification_kind_supplier_overdue', fallbackEn: 'Supplier overdue', fallbackKm: 'ហួសថ្ងៃសងអ្នកផ្គត់ផ្គង់' },
  { id: 'supplier_due', section: 'supplier_credit', kinds: ['supplier_credit_due'], labelKey: 'notification_kind_supplier_due', fallbackEn: 'Supplier due', fallbackKm: 'ជិតដល់ថ្ងៃសងអ្នកផ្គត់ផ្គង់' },
]

const CHIP_BY_KIND = new Map(NOTIFICATION_KIND_CHIPS.flatMap((chip) => chip.kinds.map((kind) => [kind, chip] as const)))

export function chipIdOfKind(kind: string | undefined): string {
  return CHIP_BY_KIND.get(String(kind || ''))?.id || ''
}

export function sectionOfChip(chipId: string): string {
  return NOTIFICATION_KIND_CHIPS.find((chip) => chip.id === chipId)?.section || ''
}

type SectionLike = {
  id: string
  summary?: string
  summaryParams?: Record<string, unknown>
  truncated?: boolean
  items?: { kind?: string }[]
}

/**
 * The chips with something to show, in the sections' order. A list that is cut short may hold back every row of its
 * second kind (low stock after out of stock, expiring after expired): the Worker's summary says they exist.
 */
export function chipsWithAlerts(sections: SectionLike[]): NotificationKindChip[] {
  const found: NotificationKindChip[] = []
  for (const section of sections) {
    const present = new Set((section.items || []).map((entry) => chipIdOfKind(entry.kind)))
    if (section.id === 'inventory' && section.truncated && /\blow stock\b/i.test(section.summary || '')) present.add('low_stock')
    if (section.id === 'expiry' && section.truncated && Number(section.summaryParams?.expiringCount) > 0) present.add('expiring')
    if (section.id === 'expiry' && section.truncated && Number(section.summaryParams?.unreadableCount) > 0) present.add('expiry_check')
    for (const chip of NOTIFICATION_KIND_CHIPS) {
      if (present.has(chip.id) && !found.includes(chip)) found.push(chip)
    }
  }
  return found
}
