-- The one draft of what each plan includes. No shop and no public route reads it.
-- revision goes up by one on every saved change and stops two open tabs overwriting each other.
CREATE TABLE plan_draft (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Who made a change, and the changed values before and after it.
ALTER TABLE audit_log ADD COLUMN actor TEXT;
ALTER TABLE audit_log ADD COLUMN before_value TEXT;
ALTER TABLE audit_log ADD COLUMN after_value TEXT;
