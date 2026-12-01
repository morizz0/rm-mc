/**
 * Agent access tokens for the MCP endpoint.
 *
 * Each AI client (e.g. "Claude", "ChatGPT", "Claude Code") gets its own token, sent as
 * `Authorization: Bearer <token>` in addition to the secret path. The token is shown ONCE when it is
 * created; only its SHA-256 hash is stored. Tokens can be revoked. Every payment records which agent
 * asked for it, and each agent can have its own optional 24-hour limit (on top of the global limits).
 *
 * Creating, revoking and limiting tokens is only possible in the password-protected dashboard or from
 * a command on this computer — never via MCP.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DB } from "./db";
import { DAY_MS } from "./store";

export const TOKEN_PREFIX = "rmmc_";
const MAX_NAME = 40;

export type Agent = { id: string; name: string; dailyLimit: bigint | null };
export type AgentRow = { id: string; name: string; token_hash: string; created_at: bigint; revoked_at: bigint | null; daily_limit: bigint | null; last_used_at: bigint | null };

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function logChange(db: DB, actor: string, what: string, oldV: unknown, newV: unknown, now: number) {
  db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
    now, actor, what, JSON.stringify(oldV, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    JSON.stringify(newV, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}

export function cleanAgentName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME);
}

/** Creates a token. Returns the plain token — the only moment it exists outside the agent. */
export function createAgentToken(db: DB, name: string, dailyLimit: bigint | null, actor: string, now = Date.now()): { agent: Agent; token: string } {
  const clean = cleanAgentName(name);
  if (!clean) throw new Error("Please give the agent a name.");
  if (dailyLimit !== null && dailyLimit <= 0n) throw new Error("The agent's daily limit must be greater than zero (or empty for none).");
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const id = `agt_${randomUUID()}`;
  db.transaction(() => {
    db.prepare("INSERT INTO agent_tokens (id, name, token_hash, created_at, daily_limit) VALUES (?, ?, ?, ?, ?)").run(
      id, clean, sha(token), now, dailyLimit,
    );
    logChange(db, actor, "agent_token_create", null, { agent: clean, dailyLimit }, now);
  }).immediate();
  return { agent: { id, name: clean, dailyLimit }, token };
}

export function revokeAgentToken(db: DB, id: string, actor: string, now = Date.now()): boolean {
  return db.transaction(() => {
    const row = db.prepare("SELECT name FROM agent_tokens WHERE id = ? AND revoked_at IS NULL").get(id) as { name: string } | undefined;
    if (!row) return false;
    db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(now, id);
    logChange(db, actor, "agent_token_revoke", { agent: row.name }, null, now);
    return true;
  }).immediate();
}

export function setAgentLimit(db: DB, id: string, dailyLimit: bigint | null, actor: string, now = Date.now()): boolean {
  if (dailyLimit !== null && dailyLimit <= 0n) throw new Error("The agent's daily limit must be greater than zero (or empty for none).");
  return db.transaction(() => {
    const row = db.prepare("SELECT name, daily_limit FROM agent_tokens WHERE id = ? AND revoked_at IS NULL").get(id) as
      | { name: string; daily_limit: bigint | null }
      | undefined;
    if (!row) return false;
    db.prepare("UPDATE agent_tokens SET daily_limit = ? WHERE id = ?").run(dailyLimit, id);
    logChange(db, actor, "agent_limit", { agent: row.name, dailyLimit: row.daily_limit }, { agent: row.name, dailyLimit }, now);
    return true;
  }).immediate();
}

/** Looks up an ACTIVE agent by its plain token (constant-time hash comparison). */
export function agentForToken(db: DB, token: string, now = Date.now()): Agent | null {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const hash = Buffer.from(sha(token), "hex");
  const rows = db.prepare("SELECT id, name, token_hash, daily_limit FROM agent_tokens WHERE revoked_at IS NULL").all() as AgentRow[];
  for (const r of rows) {
    const stored = Buffer.from(r.token_hash, "hex");
    if (stored.length === hash.length && timingSafeEqual(stored, hash)) {
      db.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").run(now, r.id);
      return { id: r.id, name: r.name, dailyLimit: r.daily_limit };
    }
  }
  return null;
}

export function getAgent(db: DB, id: string): Agent | null {
  const r = db.prepare("SELECT id, name, daily_limit FROM agent_tokens WHERE id = ? AND revoked_at IS NULL").get(id) as AgentRow | undefined;
  return r ? { id: r.id, name: r.name, dailyLimit: r.daily_limit } : null;
}

export type AgentOverview = { id: string; name: string; createdAt: number; lastUsedAt: number | null; dailyLimit: bigint | null; spent24h: bigint };

/** Active agents with their spending in the last 24 hours (paid + pending, like the global limit). */
export function agentOverview(db: DB, countedSql: string, now = Date.now()): AgentOverview[] {
  const rows = db.prepare("SELECT * FROM agent_tokens WHERE revoked_at IS NULL ORDER BY created_at").all() as AgentRow[];
  return rows.map((r) => {
    const s = db
      .prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE ${countedSql} AND agent_id = @agent`)
      .get({ now, since: now - DAY_MS, agent: r.id }) as { total: bigint };
    return {
      id: r.id, name: r.name, createdAt: Number(r.created_at), lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
      dailyLimit: r.daily_limit, spent24h: BigInt(s.total),
    };
  });
}

/** Extracts the token from an `Authorization: Bearer …` header (null if absent/malformed). */
export function bearerToken(headers: Headers): string | null {
  const h = headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1]! : null;
}

// ---------- setting: allow connections WITHOUT a token (secret path only) ----------

export function pathOnlyAllowed(db: DB): boolean {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'allow_path_only'").get() as { value: string } | undefined;
  return r ? r.value === "true" : true; // default during the transition: allowed (see README)
}

export function setPathOnlyAllowed(db: DB, allowed: boolean, actor: string, now = Date.now()): void {
  db.transaction(() => {
    const old = pathOnlyAllowed(db);
    db.prepare("INSERT INTO settings (key, value) VALUES ('allow_path_only', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(allowed));
    logChange(db, actor, "allow_path_only", old, allowed, now);
  }).immediate();
}
