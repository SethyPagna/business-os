// The words for every key the Worker (routes/notifications.ts) and the bell's own import rows send.
// Kept out of NotificationCenter.tsx so a test can render each one in Khmer without a browser.

export type CopyParams = Record<string, string | number | boolean | null | undefined>
export type CopyT = (key: string) => string
export type CopyRenderer = (params: CopyParams, t: CopyT) => string
export type StatusLabel = (status: string, t: CopyT) => string

function packText(t: CopyT, key: string, params: CopyParams = {}): string {
  const template = t(key)
  if (!template || template === key) return ''
  return Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), template)
}

// `_one` is the whole phrase for exactly one.
function counted(t: CopyT, key: string, count: unknown, params: CopyParams = {}): string {
  return packText(t, Number(count) === 1 ? `${key}_one` : key, { ...params, count: Number(count) })
}

const joined = (parts: Array<string | null>, separator = ' • '): string => parts.filter(Boolean).join(separator)

function windowed(t: CopyT, key: string, count: unknown, days: unknown): string {
  return packText(t, Number(days) === 1 ? `${key}_day` : key, { count: Number(count), days: Number(days) })
}

export function createNotificationCopy(statusLabel: StatusLabel): Record<string, CopyRenderer> {
  const salesSummary: CopyRenderer = ({ awaitingPaymentCount, awaitingDeliveryCount }, t) => joined([
    awaitingPaymentCount ? `${awaitingPaymentCount} ${statusLabel('awaiting_payment', t)}` : null,
    awaitingDeliveryCount ? `${awaitingDeliveryCount} ${statusLabel('awaiting_delivery', t)}` : null,
  ])
  return {
    notification_inventory_summary: ({ outCount, lowCount }, t) => joined([
      outCount ? counted(t, 'notification_sum_out_of_stock', outCount) : null,
      lowCount ? counted(t, 'notification_sum_low_stock', lowCount) : null,
    ]),
    notification_expiry_summary: ({ expiredCount, expiringCount, unreadableCount, days }, t) => joined([
      expiredCount ? counted(t, 'notification_sum_expired', expiredCount) : null,
      expiringCount ? windowed(t, 'notification_sum_expiring', expiringCount, days) : null,
      unreadableCount ? counted(t, 'notification_sum_expiry_check', unreadableCount) : null,
    ]),
    notification_supplier_credit_summary: ({ overdueCount, dueCount, days }, t) => joined([
      overdueCount ? counted(t, 'notification_sum_overdue', overdueCount) : null,
      dueCount ? windowed(t, 'notification_sum_due', dueCount, days) : null,
    ]),
    notification_sales_summary: salesSummary,
    notification_loyalty_summary: ({ count, threshold }, t) => counted(t, 'notification_sum_loyalty', count, { threshold: Number(threshold) }),
    notification_imports_summary: ({ count }, t) => counted(t, 'notification_sum_imports', count),
    notification_portal_summary: ({ count }, t) => counted(t, 'notification_sum_submissions', count),
    notification_security_summary: ({ deviceCount, countryCount }, t) => joined([
      Number(deviceCount) ? counted(t, 'notification_sum_devices', deviceCount) : null,
      Number(countryCount) ? counted(t, 'notification_sum_countries', countryCount) : null,
    ], ', '),
    notification_system_backup_summary: (_params, t) => packText(t, 'notification_sum_backup'),
    notification_system_drive_sync_summary: (_params, t) => packText(t, 'notification_sum_drive_sync'),

    notification_inventory_out_of_stock: (_params, t) => packText(t, 'notification_meta_out_of_stock'),
    notification_inventory_low_stock: ({ quantity }, t) => packText(t, 'notification_meta_low_stock', { quantity: Number(quantity) }),
    notification_sales_awaiting_payment: ({ totalUsd }, t) => `${statusLabel('awaiting_payment', t)} • $${totalUsd}`,
    notification_sales_awaiting_delivery: ({ totalUsd }, t) => `${statusLabel('awaiting_delivery', t)} • $${totalUsd}`,
    notification_loyalty_points_balance: ({ balance }, t) => counted(t, 'notification_meta_points', balance),
    notification_portal_pending_review: (_params, t) => packText(t, 'notification_meta_pending_review'),
    notification_portal_pending_review_platform: ({ platform }, t) => joined([packText(t, 'notification_meta_pending_review'), String(platform || '')]),
    notification_device_pending: ({ username }, t) => packText(t, 'notification_meta_device_pending', { username: String(username ?? '') }),
    notification_device_new_country: ({ previousCountry, newCountry }, t) => packText(t, 'notification_meta_new_country', {
      newCountry: String(newCountry || packText(t, 'unknown')),
      previousCountry: String(previousCountry || packText(t, 'unknown')),
    }),
    notification_supplier_credit_overdue: ({ days, dueDate }, t) => counted(t, 'notification_meta_overdue', days, { days: Number(days), date: String(dueDate ?? '') }),
    notification_supplier_credit_due: ({ days, dueDate }, t) => counted(t, 'notification_meta_due', days, { days: Number(days), date: String(dueDate ?? '') }),
    notification_product_expired: ({ days, expiryDate }, t) => counted(t, 'notification_meta_expired', days, { days: Number(days), date: String(expiryDate ?? '') }),
    notification_product_expiring: ({ days, expiryDate }, t) => counted(t, 'notification_meta_expiring', days, { days: Number(days), date: String(expiryDate ?? '') }),
    notification_product_expiry_check: ({ text }, t) => packText(t, 'notification_meta_expiry_check', { text: String(text ?? '') }),
    notification_import_warnings: ({ count }, t) => counted(t, 'notification_meta_warnings', count),
    notification_import_state_awaiting_review: (_params, t) => packText(t, 'notification_import_state_awaiting_review'),
    notification_import_state_completed: (_params, t) => packText(t, 'notification_import_state_completed'),
    notification_import_state_completed_with_errors: (_params, t) => packText(t, 'notification_import_state_completed_with_errors'),
    notification_import_state_failed: (_params, t) => packText(t, 'notification_import_state_failed'),
    notification_import_state_cancelled: (_params, t) => packText(t, 'notification_import_state_cancelled'),
    notification_drive_off_meta: (_params, t) => packText(t, 'notification_drive_off_meta'),
    notification_drive_sync_off_meta: (_params, t) => packText(t, 'notification_drive_sync_off_meta'),
    notification_backup_missing_meta: ({ hours }, t) => packText(t, 'notification_backup_missing_meta', { hours: Number(hours) }),
    notification_system_drive_sync_reconnect: (_params, t) => packText(t, 'notification_meta_drive_reconnect'),
  }
}

/** A row's label: the pack text for `labelKey` with its params, else the Worker's English. */
export function notificationLabel(t: CopyT, labelKey: string | undefined, params: CopyParams | undefined, fallback: string): string {
  return (labelKey ? packText(t, labelKey, params) : '') || fallback
}

export const SECTION_LABEL_KEYS: Record<string, string> = {
  inventory: 'notification_inventory',
  sales: 'sales',
  loyalty: 'loyalty_points',
  portal: 'customer_portal',
  system: 'system',
  imports: 'notification_imports',
  expiry: 'notification_expiry_title',
  supplier_credit: 'notification_supplier_credit_title',
  security: 'security',
}
