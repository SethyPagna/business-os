import { EMPTY_CUSTOMER } from '../../constants.ts'
import { resolveSelectableCustomerById, type CustomerIdentityFields } from '../../utils/customerIdentity.ts'

type OrderCustomer = Record<string, unknown> & { id?: unknown; name?: string }
type OrderWithCustomer = { id?: unknown; customer?: OrderCustomer | null; customerSearch?: string; goneCustomer?: string; checkoutRequestId?: string; membershipDiscountUsd?: string; membershipDiscountKhr?: string; membershipRedeemUnits?: string }

const NO_MEMBER_DISCOUNT = { membershipDiscountUsd: '', membershipDiscountKhr: '', membershipRedeemUnits: '' }

/** A chosen customer with its member discount, at hand while its name in the box of that order is typed over. */
export type SetAsideCustomer = { orderId: unknown; held: { customer: OrderCustomer; customerSearch: string } & typeof NO_MEMBER_DISCOUNT }

/** Whom to keep at hand for the next key: the customer chosen on this order, until the box is emptied. */
export function customerSetAside(order: OrderWithCustomer, value: string, aside: SetAsideCustomer | null): SetAsideCustomer | null {
  if (!value.trim()) return null
  if (order.customer?.id == null) return aside?.orderId === order.id && order.customerSearch?.trim() ? aside : null
  const { customer, customerSearch = '', membershipDiscountUsd = '', membershipDiscountKhr = '', membershipRedeemUnits = '' } = order
  return { orderId: order.id, held: { customer, customerSearch, membershipDiscountUsd, membershipDiscountKhr, membershipRedeemUnits } }
}

/** What typing in the customer box does to the order. Text that is no longer the chosen customer's name is another buyer: the first customer's id, phone,
 *  address and membership stay behind, and come back with the full name. A buyer without an id keeps the phone and address typed for them. */
export function typedCustomerPatch(order: OrderWithCustomer, value: string, aside: SetAsideCustomer | null = null): { customerSearch: string; customer?: OrderCustomer } & Partial<typeof NO_MEMBER_DISCOUNT> {
  const customer: OrderCustomer = order.customer ?? { ...EMPTY_CUSTOMER }
  if (customer.id == null && aside && value.trim() === aside.held.customerSearch.trim()) return { ...aside.held, customerSearch: value }
  if (customer.id == null) return { customerSearch: value, customer: { ...customer, name: value } }
  if (value.trim() === String(order.customerSearch ?? '').trim()) return { customerSearch: value }
  return { customerSearch: value, customer: { ...EMPTY_CUSTOMER, name: value }, ...NO_MEMBER_DISCOUNT }
}

/** Whether the server's own answer says the customer is gone. A failed or slow read, or an answer without a list, says nothing about the customer. */
export function customerIsGone(answer: unknown, id: unknown): boolean {
  const rows = Array.isArray(answer) ? answer : (answer as { items?: unknown } | null | undefined)?.items
  return Array.isArray(rows) && resolveSelectableCustomerById(rows as Array<CustomerIdentityFields & { id?: unknown }>, id) === null
}

/** The order without a customer that is gone, which keeps the name to say so until another is chosen; null when this order does not hold that customer, or is
 *  waiting for the answer to its sale. */
export function withoutGoneCustomer<T extends OrderWithCustomer>(order: T, id: unknown): T | null {
  if (order.checkoutRequestId || id == null || String(order.customer?.id ?? '') !== String(id)) return null
  return { ...order, customer: { ...EMPTY_CUSTOMER }, customerSearch: '', goneCustomer: String(order.customer?.name || ''), ...NO_MEMBER_DISCOUNT }
}
