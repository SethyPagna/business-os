// The names src/index.ts and lib/publicSeo.ts import from here. The rules are in
// documentIdentity.ts, documentRoutes.ts and publicHostGate.ts. All but
// isAdminDocumentHost can go once index.ts drops its import of them.
export { APP_DOCUMENT_ROUTES } from './documentRoutes'
export { shouldRewriteAppDocument as shouldRewriteAdminDocument } from './documentIdentity'
export { isStaffHostname as isAdminDocumentHost } from './publicHostGate'
export const ADMIN_DOCUMENT_REWRITES: never[] = []
