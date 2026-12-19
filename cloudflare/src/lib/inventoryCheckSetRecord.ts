// The record a Set, its Undo or its Redo leaves in the count history names the count it closed or reopened (scope_json closes / reopens). A reader of "the latest count of a product" shows that
// record only when the session it points at is closed: while that session is open (an unsubmitted draft, or a closed count resumed) the record is part of it, and it appears when the session closes.
// A pointer to a session that does not exist hides the record.
// Not used, on purpose: the Set closer (stockSetClosesIssue.ts), which reads drafts for stock safety, and the task readers that share the done rule (inventoryCheckTasks.ts finalCountSql,
// readTaskCountedUnits, inEffectCounterSql). For a task the Set is the administrator's own final count: it ticks the product, and the task's approve dialog and own-count rule show that same
// record (its own figure and author, never the draft's lines or approval), so a waiting task never holds a product without a figure.
// `s` is the alias of the session row whose scope_json is read. A normal count has no pointer, so the lookup never runs for it.
export const setRecordVisibleSql = (s: string): string => {
  const via = `COALESCE(json_extract(${s}.scope_json,'$.closes'), json_extract(${s}.scope_json,'$.reopens'))`
  return `(${via} IS NULL OR EXISTS(SELECT 1 FROM inventory_check_sessions vs WHERE vs.id=${via} AND vs.status='closed'))`
}
