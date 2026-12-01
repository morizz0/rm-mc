/**
 * SQLite database (better-sqlite3). All amounts are INTEGER base units and are read back as
 * JavaScript bigint (safeIntegers), so no floating point ever touches money.
 *
 * Append-only tables (`events`, `rule_changes`) are protected by triggers: UPDATE and DELETE
 * are rejected by the database itself.
 */
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rules (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  mode                     TEXT    NOT NULL CHECK (mode IN ('always_ask','autonomous','stopped')),
  autonomous_limit         INTEGER NOT NULL CHECK (autonomous_limit >= 0),
  max_per_payment          INTEGER NOT NULL CHECK (max_per_payment > 0),
  daily_limit              INTEGER NOT NULL CHECK (daily_limit > 0),
  per_recipient_daily_limit INTEGER NOT NULL CHECK (per_recipient_daily_limit > 0),
  unknown_recipient        TEXT    NOT NULL CHECK (unknown_recipient IN ('approval','reject')),
  updated_at               INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS allowlist (
  address   TEXT PRIMARY KEY CHECK (address = lower(address) AND length(address) = 42),
  label     TEXT NOT NULL,
  added_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id                 TEXT PRIMARY KEY,
  created_at         INTEGER NOT NULL,
  url                TEXT NOT NULL,
  agent_reason       TEXT NOT NULL,
  agent_max_amount   INTEGER NOT NULL,
  network            TEXT NOT NULL,
  asset              TEXT NOT NULL,
  amount             INTEGER NOT NULL CHECK (amount >= 0), -- 0 only for unparseable/rejected requests
  recipient          TEXT NOT NULL,
  requirement_json   TEXT NOT NULL,
  decision           TEXT NOT NULL CHECK (decision IN ('ALLOWED_AUTONOMOUS','APPROVAL_REQUIRED','REJECTED')),
  rule               TEXT NOT NULL,
  rule_reason        TEXT NOT NULL,
  status             TEXT NOT NULL,
  approval_expires_at INTEGER,
  approved_at        INTEGER,
  tx_hash            TEXT,
  merchant_response  TEXT,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_created ON payments(created_at);
CREATE INDEX IF NOT EXISTS payments_recipient ON payments(recipient, created_at);

-- One-time approval tokens. Only the SHA-256 hash is stored, never the token itself.
CREATE TABLE IF NOT EXISTS approval_tokens (
  payment_id  TEXT PRIMARY KEY REFERENCES payments(id),
  token_hash  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

-- Dashboard sessions (only hashes of session ids are stored).
CREATE TABLE IF NOT EXISTS sessions (
  id_hash     TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Login attempts, for brute-force protection.
CREATE TABLE IF NOT EXISTS login_attempts (
  at   INTEGER NOT NULL,
  ip   TEXT NOT NULL,
  ok   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_at ON login_attempts(at);

-- Access tokens for AI agents (MCP). Only the SHA-256 hash of each token is stored.
CREATE TABLE IF NOT EXISTS agent_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  daily_limit  INTEGER CHECK (daily_limit IS NULL OR daily_limit > 0),
  last_used_at INTEGER
);

-- Small key/value settings changed only in the dashboard (every change is logged in rule_changes).
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Passkeys (WebAuthn) of the owner. Only PUBLIC keys are stored; the private key never leaves the phone.
CREATE TABLE IF NOT EXISTS passkeys (
  id          TEXT PRIMARY KEY,            -- credential id (base64url)
  rp_id       TEXT NOT NULL,               -- the web address (host) it was registered for
  public_key  BLOB NOT NULL,
  counter     INTEGER NOT NULL,
  transports  TEXT NOT NULL,
  label       TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- One-time WebAuthn challenges (registration in the dashboard, or approving one specific payment).
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge   TEXT PRIMARY KEY,
  purpose     TEXT NOT NULL CHECK (purpose IN ('register','approve','owner')),
  payment_id  TEXT,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

-- Append-only audit log: every request, decision, signature, settlement and status change.
CREATE TABLE IF NOT EXISTS events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  payment_id  TEXT,
  type        TEXT NOT NULL,
  data_json   TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

-- Append-only log of rule changes (who, when, old -> new).
CREATE TABLE IF NOT EXISTS rule_changes (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  actor     TEXT NOT NULL,
  what      TEXT NOT NULL,
  old_json  TEXT NOT NULL,
  new_json  TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS rule_changes_no_update BEFORE UPDATE ON rule_changes
  BEGIN SELECT RAISE(ABORT, 'rule_changes is append-only'); END;
CREATE TRIGGER IF NOT EXISTS rule_changes_no_delete BEFORE DELETE ON rule_changes
  BEGIN SELECT RAISE(ABORT, 'rule_changes is append-only'); END;
`;

export function openDb(path = process.env.DATABASE_PATH || "data/rm-mc.db"): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.defaultSafeIntegers(true);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Adds columns introduced after the first version to existing databases (idempotent). */
function migrate(db: DB): void {
  const cols = (db.prepare("PRAGMA table_info(payments)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes("agent_id")) {
    db.exec("ALTER TABLE payments ADD COLUMN agent_id TEXT"); // which agent token asked (NULL = secret path only / CLI)
    db.exec("ALTER TABLE payments ADD COLUMN agent_name TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS payments_agent ON payments(agent_id, created_at)");
  // Challenges are short-lived (minutes), so an old table can simply be recreated with the new purposes.
  const ch = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'webauthn_challenges'").get() as { sql: string } | undefined;
  if (ch && !ch.sql.includes("'owner'")) {
    db.exec("DROP TABLE webauthn_challenges");
    db.exec(SCHEMA);
  }
}

/** Appends one audit event. Never updates or deletes. */
export function appendEvent(db: DB, at: number, paymentId: string | null, type: string, data: unknown): void {
  db.prepare("INSERT INTO events (at, payment_id, type, data_json) VALUES (?, ?, ?, ?)").run(
    at,
    paymentId,
    type,
    JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}
