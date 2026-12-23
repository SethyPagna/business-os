-- The one owner account. The CHECK keeps a second account from ever existing.
CREATE TABLE owner_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  totp_secret TEXT NOT NULL,
  last_totp_step INTEGER NOT NULL DEFAULT 0,
  -- Wrong sign-in tries since the last sign-in, shown to the owner.
  failed_tries INTEGER NOT NULL DEFAULT 0,
  -- Raised to withdraw every known-browser cookie.
  browser_generation INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  used_at TEXT
);

-- Only the SHA-256 of a session token is stored. Times are milliseconds since 1970.
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  -- owner_account.failed_tries as it stood when this session began.
  failed_before INTEGER NOT NULL DEFAULT 0,
  -- Wrong six-digit codes on publish-like routes; the fifth ends the session.
  wrong_codes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  event TEXT NOT NULL,
  network TEXT NOT NULL,
  detail TEXT
);

-- Guessing limits: one row per bucket and key, so a full limit costs one row to read.
-- window_start is milliseconds since 1970.
CREATE TABLE rate_counters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  client_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  UNIQUE (bucket, client_key)
);

-- Same shape as the shop's table: the shared lockout module reads it.
CREATE TABLE login_lockouts (
  username TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- A setup code that has been used never works again, even while the secret stays.
CREATE TABLE setup_marks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  used_at TEXT NOT NULL
);
