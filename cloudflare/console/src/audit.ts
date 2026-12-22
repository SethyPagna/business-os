// The console only ever adds to the audit log. `where` limits the row to the case in which
// the change it describes really happens, inside the same batch.
export function auditStatement(event: string, network: string, detail: string | null = null, where?: { sql: string; params: Record<string, unknown> }) {
  return {
    sql: `INSERT INTO audit_log (at, event, network, detail) SELECT @at, @event, @network, @detail${where ? ` WHERE ${where.sql}` : ''}`,
    params: { at: new Date().toISOString(), event, network, detail, ...(where?.params || {}) },
  }
}
