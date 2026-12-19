// The record a Set, its Undo or its Redo leaves in the count history names the count it closed or reopened (scope_json closes / reopens). A person-facing reader shows that record only when
// the session it points at is closed: while that session is an unsubmitted draft the record is part of the draft, and it appears when the draft is submitted. The Set closer itself
// (stockSetClosesIssue.ts) keeps reading drafts on purpose and does not use this. A pointer to a session that does not exist hides the record.
// `s` is the alias of the session row whose scope_json is read. A normal count has no pointer, so the lookup never runs for it.
export const setRecordVisibleSql = (s: string): string => {
  const via = `COALESCE(json_extract(${s}.scope_json,'$.closes'), json_extract(${s}.scope_json,'$.reopens'))`
  return `(${via} IS NULL OR EXISTS(SELECT 1 FROM inventory_check_sessions vs WHERE vs.id=${via} AND vs.status='closed'))`
}
