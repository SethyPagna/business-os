// A plan change records who made it and the changed values, old and new.
export function planChangeStatement(network: string, before: Record<string, unknown>, after: Record<string, unknown>, where: { sql: string; params: Record<string, unknown> }) {
  return {
    sql: `INSERT INTO audit_log (at, event, network, actor, before_value, after_value)
      SELECT @at, 'plan_draft_changed', @network, (SELECT username FROM owner_account WHERE id = 1), @before, @after WHERE ${where.sql}`,
    params: { at: new Date().toISOString(), network, before: JSON.stringify(before), after: JSON.stringify(after), ...where.params },
  }
}

// The console only ever adds to the audit log. `where` limits the row to the case in which
// the change it describes really happens, inside the same batch.
export function auditStatement(event: string, network: string, detail: string | null = null, where?: { sql: string; params: Record<string, unknown> }) {
  return {
    sql: `INSERT INTO audit_log (at, event, network, detail) SELECT @at, @event, @network, @detail${where ? ` WHERE ${where.sql}` : ''}`,
    params: { at: new Date().toISOString(), event, network, detail, ...(where?.params || {}) },
  }
}
