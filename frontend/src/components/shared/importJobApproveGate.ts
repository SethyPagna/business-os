// Pure gating logic for BackgroundImportTracker.tsx's Approve button on a
// Contacts import job (customers/suppliers/delivery_contacts). See
// progress.md's Part 254 backlog item "Contacts import bugs" and its
// Part 313 follow-up: the user's repeated ask was for conflict resolution
// to be part of the natural upload -> review -> import flow, not an
// optional side door a reviewer can miss entirely. Before this, Approve
// and "Resolve conflicts" were two independent, unguarded buttons on the
// same job row -- nothing stopped a reviewer from clicking Approve first
// and never opening the conflicts list at all, even when the job had
// name-match rows genuinely waiting on a decision.
//
// Deliberately a soft nudge, not a hard block: clicking Approve on a job
// with unresolved conflicts the reviewer hasn't opened yet redirects to
// the conflicts modal instead of approving (once per job); clicking
// Approve again afterward proceeds normally, whether or not every row got
// an explicit decision. This matches the existing default-is-safe design
// (classifyContacts already auto-merges an undecided name-match row, see
// ContactImportConflictsModal.tsx's header comment) -- the goal is making
// sure a reviewer SEES the conflicts before committing, not forcing every
// row to be individually resolved before Approve can ever run.

export interface ApproveGateJob {
  type?: unknown
  summary?: { warned?: unknown; emptied_values?: unknown } | null
}

export const CONTACT_IMPORT_JOB_TYPES = new Set(['customers', 'suppliers', 'delivery_contacts'])

// Products deliberately have NO client-side pre-gate anymore: the old
// warned>0 check bounced hub jobs whose warnings were already resolved into
// the conflicts modal for nothing. The server's approve 409 (code
// 'product_conflicts_unresolved', computed from the same unresolved-rows
// query the review screen uses) is the one authority; the tracker reacts to
// that instead (see BackgroundImportTracker's handleApprove catch).

// `reviewedJobIds` is the caller's own per-session "conflicts modal has
// been opened for this job at least once" set -- this function doesn't
// own or mutate it, so the same logic can be unit-tested with a plain
// Set literal instead of real component state.
export function shouldPromptConflictReviewBeforeApprove(
  job: ApproveGateJob,
  reviewedJobIds: ReadonlySet<string>,
  jobId: string,
): boolean {
  if (!CONTACT_IMPORT_JOB_TYPES.has(String(job.type || ''))) return false
  // Saved values that the file's empty cells would empty are a question of the same window.
  if (!(Number(job.summary?.warned || 0) > 0 || Number(job.summary?.emptied_values || 0) > 0)) return false
  return !reviewedJobIds.has(jobId)
}
