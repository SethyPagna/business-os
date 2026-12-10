type ActorIdentity = { id?: unknown; organization_id?: unknown; organization_slug?: unknown } | null | undefined

const organizationOf = (user: ActorIdentity) => String(user?.organization_id || user?.organization_slug || '')

// Actor reconciliation: the server's account is the stored account when the id matches and the organisation matches,
// or the stored account had none yet (migration 0336 gave it one). Never an organisation lost or exchanged.
export function isSameReconciledActor(stored: ActorIdentity, server: ActorIdentity): boolean {
  if (!stored?.id || String(server?.id) !== String(stored.id)) return false
  const storedOrganization = organizationOf(stored)
  return !storedOrganization || organizationOf(server) === storedOrganization
}

// The stored account had no organisation and the server now gives it one: its unsent drafts move to the new key.
export function organizationNewlyAssigned(stored: ActorIdentity, server: ActorIdentity): boolean {
  return !!stored && !!server && String(stored.id) === String(server.id) && !stored.organization_id && !!server.organization_id
}
