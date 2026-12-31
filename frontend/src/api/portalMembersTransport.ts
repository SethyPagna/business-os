import { apiFetch } from './http.ts'

// Contacts > Members: the people who signed in on the website (cloudflare/src/routes/portalMembers.ts).

/** `phone` is the number in Contacts, sent with the customer a member is linked to. */
export type MemberCustomer = { id: number; name: string | null; number: string | null; phone?: string | null }
export type PortalMember = {
  id: number
  memberCode: string | null
  name: string
  phone: string | null
  status: 'active' | 'suspended' | 'closed'
  /** Sent back with an action, so a change somebody else made meanwhile is never overwritten. */
  version: number
  createdAt: string | null
  lastSeenAt: string | null
  /** When Telegram proved the phone number; null for a number that was only typed. */
  phoneProvedAt: string | null
  telegram: boolean
  customer: MemberCustomer | null
  /** Customers with the proved phone number who belong to no member yet. */
  suggestions: MemberCustomer[]
}
export type PortalMemberAction = 'link' | 'unlink' | 'pause' | 'resume' | 'new_telegram' | 'close'
export type PortalMemberEvent = {
  id: number
  action: PortalMemberAction
  userName: string | null
  note: string | null
  createdAt: string
  customerBefore: string | null
  customerAfter: string | null
}
export type PortalMemberFilter = 'all' | 'unlinked' | 'linked' | 'paused' | 'closed'

export function getPortalMembers(state: PortalMemberFilter, search: string, page: number): Promise<{ items: PortalMember[]; more: boolean }> {
  return apiFetch('GET', `/api/portal-members?${new URLSearchParams({ state, q: search, page: String(page) })}`) as Promise<{ items: PortalMember[]; more: boolean }>
}

export function getPortalMemberHistory(id: number): Promise<{ items: PortalMemberEvent[]; devices: number }> {
  return apiFetch('GET', `/api/portal-members/${id}/history`) as Promise<{ items: PortalMemberEvent[]; devices: number }>
}

export function changePortalMember(member: PortalMember, action: PortalMemberAction, more: { customerId?: number; note?: string } = {}): Promise<{ member: PortalMember }> {
  return apiFetch('POST', `/api/portal-members/${member.id}/actions`, { action, version: member.version, ...more }) as Promise<{ member: PortalMember }>
}
