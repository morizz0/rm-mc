/**
 * Data access for rules, allowlist and payments.
 *
 * The critical function is `evaluateAndReserve`: it reads the current spending, runs the
 * policy engine and records (= reserves) the payment inside ONE "BEGIN IMMEDIATE" transaction.
 * SQLite allows only one such writer at a time — across threads AND processes — so parallel
 * requests can never both see "enough budget left" and together exceed a limit.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isAddress } from "viem";
import { appendEvent, type DB } from "./db";
import { DEFAULT_RULES, evaluate, validateRules, type PaymentRequest, type PolicyResult, type Rules } from "./policy";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const APPROVAL_TTL_MS = 10 * 60 * 1000;

export type PaymentStatus =
  | "authorized" // allowed autonomously, payment about to be made
  | "pending_approval" // waiting for the human
  | "approved" // human said yes, re-check and payment in progress
  | "paying" // signature created, waiting for settlement
  | "paid"
  | "rejected" // by policy
  | "declined" // by the human
  | "expired" // approval window passed
  | "failed" // nothing was paid and nothing can be paid any more (failure before signing, or authorization expired unused)
  | "unconfirmed"; // signature was handed to the merchant, but no confirmation: it may still be collected (see lib/reconcile.ts)

/**
 * Statuses that count against the limits ("paid AND pending"). "unconfirmed" counts too:
 * a merchant holding a signed authorization can still collect it, even if it reported an error.
 */
export const COUNTED_STATUSES: readonly PaymentStatus[] = ["authorized", "pending_approval", "approved", "paying", "paid", "unconfirmed"];

// ---------- rules ----------

type RulesRow = {
  mode: Rules["mode"];
  autonomous_limit: bigint;
  max_per_payment: bigint;
  daily_limit: bigint;
  per_recipient_daily_limit: bigint;
  unknown_recipient: Rules["unknownRecipient"];
};

function rowToRules(r: RulesRow): Rules {
  return {
    mode: r.mode,
    autonomousLimit: r.autonomous_limit,
    maxPerPayment: r.max_per_payment,
    dailyLimit: r.daily_limit,
    perRecipientDailyLimit: r.per_recipient_daily_limit,
    unknownRecipient: r.unknown_recipient,
  };
}

const rulesJson = (r: Rules) => ({
  mode: r.mode,
  autonomousLimit: r.autonomousLimit.toString(),
  maxPerPayment: r.maxPerPayment.toString(),
  dailyLimit: r.dailyLimit.toString(),
  perRecipientDailyLimit: r.perRecipientDailyLimit.toString(),
  unknownRecipient: r.unknownRecipient,
});

/** Creates default rules and seeds the allowlist with the merchant wallet — only on first start. */
export function ensureDefaults(db: DB, merchantAddress: string | undefined, now = Date.now()): void {
  db.transaction(() => {
    const exists = db.prepare("SELECT 1 FROM rules WHERE id = 1").get();
    if (exists) return;
    writeRules(db, DEFAULT_RULES, now);
    db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
      now, "system", "rules", "null", JSON.stringify(rulesJson(DEFAULT_RULES)),
    );
    if (merchantAddress && isAddress(merchantAddress)) {
      addToAllowlist(db, merchantAddress, "Demo merchant", "system", now);
    }
  }).immediate();
}

function writeRules(db: DB, r: Rules, now: number): void {
  db.prepare(
    `INSERT INTO rules (id, mode, autonomous_limit, max_per_payment, daily_limit, per_recipient_daily_limit, unknown_recipient, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, autonomous_limit=excluded.autonomous_limit,
       max_per_payment=excluded.max_per_payment, daily_limit=excluded.daily_limit,
       per_recipient_daily_limit=excluded.per_recipient_daily_limit, unknown_recipient=excluded.unknown_recipient,
       updated_at=excluded.updated_at`,
  ).run(r.mode, r.autonomousLimit, r.maxPerPayment, r.dailyLimit, r.perRecipientDailyLimit, r.unknownRecipient, now);
}

export function getRules(db: DB): Rules {
  const row = db.prepare("SELECT * FROM rules WHERE id = 1").get() as RulesRow | undefined;
  if (!row) throw new Error("Rules are not initialised.");
  return rowToRules(row);
}

/** Only the password-protected dashboard may call this. Never exposed via MCP. */
export function updateRules(db: DB, next: Rules, actor: string, now = Date.now()): void {
  const error = validateRules(next);
  if (error) throw new Error(error);
  db.transaction(() => {
    const old = getRules(db);
    writeRules(db, next, now);
    db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
      now, actor, "rules", JSON.stringify(rulesJson(old)), JSON.stringify(rulesJson(next)),
    );
  }).immediate();
}

// ---------- allowlist ----------

export function getAllowlist(db: DB): Array<{ address: string; label: string }> {
  return db.prepare("SELECT address, label FROM allowlist ORDER BY added_at").all() as Array<{ address: string; label: string }>;
}

export function addToAllowlist(db: DB, address: string, label: string, actor: string, now = Date.now()): void {
  if (!isAddress(address)) throw new Error("Invalid address.");
  const cleanLabel = label.trim().slice(0, 60);
  db.transaction(() => {
    db.prepare("INSERT INTO allowlist (address, label, added_at) VALUES (?, ?, ?)").run(address.toLowerCase(), cleanLabel, now);
    db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
      now, actor, "allowlist_add", "null", JSON.stringify({ address: address.toLowerCase(), label: cleanLabel }),
    );
  })();
}

export function removeFromAllowlist(db: DB, address: string, actor: string, now = Date.now()): void {
  const addr = address.toLowerCase();
  db.transaction(() => {
    const old = db.prepare("SELECT address, label FROM allowlist WHERE address = ?").get(addr);
    if (!old) return;
    db.prepare("DELETE FROM allowlist WHERE address = ?").run(addr);
    db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
      now, actor, "allowlist_remove", JSON.stringify(old), "null",
    );
  })();
}

// ---------- spending ----------

const COUNTED_SQL = `status IN (${COUNTED_STATUSES.map((s) => `'${s}'`).join(",")})
  AND NOT (status = 'pending_approval' AND approval_expires_at <= @now)
  AND created_at > @since`;

/** SQL condition for "counts against the limits" — exported for per-agent overviews. Params: @now, @since. */
export const COUNTED_CONDITION = COUNTED_SQL;

/** Paid + pending of ONE agent in the last 24 hours. */
export function spentByAgentLast24h(db: DB, now: number, agentId: string, excludeId?: string): bigint {
  const row = db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE ${COUNTED_SQL} AND agent_id = @agent` + (excludeId ? " AND id <> @exclude" : ""))
    .get({ now, since: now - DAY_MS, agent: agentId, exclude: excludeId ?? null }) as { total: bigint };
  return BigInt(row.total);
}

type AgentLimitRow = { name: string; daily_limit: bigint | null; revoked_at: bigint | null };

/** Current state of an agent token, read inside the caller's transaction. */
function agentLimitContext(db: DB, agentId: string | null | undefined, now: number, excludeId?: string) {
  if (!agentId) return { ctx: null, revoked: false };
  const a = db.prepare("SELECT name, daily_limit, revoked_at FROM agent_tokens WHERE id = ?").get(agentId) as AgentLimitRow | undefined;
  if (!a || a.revoked_at !== null) return { ctx: null, revoked: true };
  return { ctx: { name: a.name, dailyLimit: a.daily_limit, spentLast24h: spentByAgentLast24h(db, now, agentId, excludeId) }, revoked: false };
}

export function spentLast24h(db: DB, now: number, recipient?: string, excludeId?: string): bigint {
  const params = { now, since: now - DAY_MS, recipient: recipient?.toLowerCase() ?? null, exclude: excludeId ?? null };
  const sql = `SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE ${COUNTED_SQL}` +
    (recipient ? " AND recipient = @recipient" : "") +
    (excludeId ? " AND id <> @exclude" : "");
  const row = db.prepare(sql).get(params) as { total: bigint };
  return BigInt(row.total);
}

// ---------- atomic check + reserve ----------

export type ReserveInput = PaymentRequest & {
  url: string;
  agentReason: string;
  /** The exact, verified payment requirement (snapshot) as JSON-safe object. */
  requirement: unknown;
  /** The agent token that asked (null: secret path only, or the command line). */
  agentId?: string | null;
};

export type ReserveResult = {
  paymentId: string;
  status: PaymentStatus;
  policy: PolicyResult;
  approvalExpiresAt: number | null;
  /**
   * One-time approval token (only for pending_approval). INTERNAL: goes to the push notification only,
   * never to the agent / MCP. Only its hash is stored.
   */
  approvalToken: string | null;
};

export const MAX_APPROVAL_REQUESTS_PER_HOUR = 5;

export function evaluateAndReserve(db: DB, input: ReserveInput, now = Date.now()): ReserveResult {
  return db.transaction((): ReserveResult => {
    expireStale(db, now);
    const rules = getRules(db);
    const allowlist = new Set(getAllowlist(db).map((a) => a.address));
    const recipient = input.recipient.toLowerCase();
    const agent = agentLimitContext(db, input.agentId, now);

    let policy = agent.revoked
      ? { decision: "REJECTED" as const, rule: "agent_revoked", reason: "This agent's access token has been revoked." }
      : evaluate(input, {
          rules,
          allowlist,
          spentLast24h: spentLast24h(db, now),
          spentToRecipientLast24h: spentLast24h(db, now, recipient),
          agent: agent.ctx,
        });

    // Flood protection: at most N approval requests per hour.
    if (policy.decision === "APPROVAL_REQUIRED") {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE decision = 'APPROVAL_REQUIRED' AND created_at > ?")
        .get(now - 60 * 60 * 1000) as { n: bigint };
      if (Number(row.n) >= MAX_APPROVAL_REQUESTS_PER_HOUR) {
        policy = {
          decision: "REJECTED",
          rule: "approval_rate_limit",
          reason: `Too many approval requests: at most ${MAX_APPROVAL_REQUESTS_PER_HOUR} per hour. Try again later.`,
        };
      }
    }

    const status: PaymentStatus =
      policy.decision === "ALLOWED_AUTONOMOUS" ? "authorized"
      : policy.decision === "APPROVAL_REQUIRED" ? "pending_approval"
      : "rejected";
    const approvalExpiresAt = status === "pending_approval" ? now + APPROVAL_TTL_MS : null;
    const paymentId = `pay_${randomUUID()}`;

    db.prepare(
      `INSERT INTO payments (id, created_at, url, agent_reason, agent_max_amount, network, asset, amount, recipient,
         requirement_json, decision, rule, rule_reason, status, approval_expires_at, updated_at, agent_id, agent_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      paymentId, now, input.url, input.agentReason, input.agentMaxAmount, input.network, input.asset.toLowerCase(),
      input.amount, recipient, JSON.stringify(input.requirement), policy.decision, policy.rule, policy.reason,
      status, approvalExpiresAt, now, input.agentId ?? null, agent.ctx?.name ?? null,
    );

    appendEvent(db, now, paymentId, "requested", {
      agent: agent.ctx?.name ?? null,
      url: input.url,
      agentReason: input.agentReason,
      agentMaxAmount: input.agentMaxAmount,
      requirement: input.requirement,
    });
    appendEvent(db, now, paymentId, "decision", { ...policy, status });

    let approvalToken: string | null = null;
    if (status === "pending_approval") {
      approvalToken = newToken();
      db.prepare("INSERT INTO approval_tokens (payment_id, token_hash, expires_at) VALUES (?, ?, ?)").run(
        paymentId, hashToken(approvalToken), approvalExpiresAt,
      );
      appendEvent(db, now, paymentId, "approval_requested", { expiresAt: approvalExpiresAt });
    }

    return { paymentId, status, policy, approvalExpiresAt, approvalToken };
  }).immediate();
}

// ---------- approval tokens ----------

/** 256 random bits, URL-safe. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function tokenMatches(token: unknown, storedHash: string): boolean {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return false;
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Marks every pending approval whose time is up as "expired" (a new log entry each). */
export function expireStale(db: DB, now = Date.now()): number {
  return db.transaction(() => {
    const stale = db
      .prepare("SELECT id FROM payments WHERE status = 'pending_approval' AND approval_expires_at <= ?")
      .all(now) as Array<{ id: string }>;
    for (const { id } of stale) {
      setStatus(db, id, "expired", now, "expired", { reason: "No decision within the approval window. Treated as declined." });
    }
    return stale.length;
  })();
}

export type TokenCheck =
  | { ok: true; row: PaymentRow }
  | { ok: false; reason: string };

/** Read-only token check (for SHOWING the approval page). Does NOT consume the token. */
export function checkApprovalToken(db: DB, paymentId: string, token: unknown, now = Date.now()): TokenCheck {
  expireStale(db, now);
  const t = db.prepare("SELECT token_hash, expires_at, used_at FROM approval_tokens WHERE payment_id = ?").get(paymentId) as
    | { token_hash: string; expires_at: bigint; used_at: bigint | null }
    | undefined;
  if (!t || !tokenMatches(token, t.token_hash)) return { ok: false, reason: "This approval link is invalid." };
  if (t.used_at !== null) return { ok: false, reason: "This approval link has already been used." };
  const row = getPayment(db, paymentId);
  if (!row) return { ok: false, reason: "This approval link is invalid." };
  if (row.status === "expired" || Number(t.expires_at) <= now) return { ok: false, reason: "This approval request has expired." };
  if (row.status !== "pending_approval") return { ok: false, reason: `This payment is no longer waiting for approval (status: ${row.status}).` };
  return { ok: true, row };
}

/**
 * Consumes the one-time token and records the human decision — atomically.
 * Only the first valid call wins; every later call (double click, replay) is refused.
 */
export function decideApproval(
  db: DB,
  paymentId: string,
  token: unknown,
  decision: "approve" | "decline",
  now = Date.now(),
): TokenCheck {
  return db.transaction((): TokenCheck => {
    const check = checkApprovalToken(db, paymentId, token, now);
    if (!check.ok) {
      appendEvent(db, now, paymentId, "approval_attempt_refused", { reason: check.reason });
      return check;
    }
    const used = db.prepare("UPDATE approval_tokens SET used_at = ? WHERE payment_id = ? AND used_at IS NULL").run(now, paymentId);
    if (used.changes !== 1) return { ok: false, reason: "This approval link has already been used." };
    if (decision === "approve") {
      setStatus(db, paymentId, "approved", now, "approved", { by: "human via approval link" }, { approved_at: now });
    } else {
      setStatus(db, paymentId, "declined", now, "declined", { by: "human via approval link" });
    }
    return { ok: true, row: getPayment(db, paymentId)! };
  }).immediate();
}

// ---------- payment records ----------

export type PaymentRow = {
  id: string;
  created_at: bigint;
  url: string;
  agent_reason: string;
  agent_max_amount: bigint;
  network: string;
  asset: string;
  amount: bigint;
  recipient: string;
  requirement_json: string;
  decision: PolicyResult["decision"];
  rule: string;
  rule_reason: string;
  status: PaymentStatus;
  approval_expires_at: bigint | null;
  approved_at: bigint | null;
  tx_hash: string | null;
  merchant_response: string | null;
  updated_at: bigint;
  agent_id: string | null;
  agent_name: string | null;
};

export function getPayment(db: DB, id: string): PaymentRow | undefined {
  return db.prepare("SELECT * FROM payments WHERE id = ?").get(id) as PaymentRow | undefined;
}

/** Records a request that was rejected before policy evaluation (e.g. broken 402, blocked URL). */
export function recordRejectedRequest(
  db: DB,
  input: { url: string; agentReason: string; agentMaxAmount: bigint; rule: string; reason: string; details?: unknown; agentId?: string | null; agentName?: string | null },
  now = Date.now(),
): string {
  const paymentId = `pay_${randomUUID()}`;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO payments (id, created_at, url, agent_reason, agent_max_amount, network, asset, amount, recipient,
         requirement_json, decision, rule, rule_reason, status, updated_at, agent_id, agent_name)
       VALUES (?, ?, ?, ?, ?, '', '', 0, '', 'null', 'REJECTED', ?, ?, 'rejected', ?, ?, ?)`,
    ).run(paymentId, now, input.url.slice(0, 2048), input.agentReason, input.agentMaxAmount, input.rule, input.reason, now, input.agentId ?? null, input.agentName ?? null);
    appendEvent(db, now, paymentId, "requested", { url: input.url, agentReason: input.agentReason, agentMaxAmount: input.agentMaxAmount });
    appendEvent(db, now, paymentId, "decision", { decision: "REJECTED", rule: input.rule, reason: input.reason, details: input.details ?? null, status: "rejected" });
  }).immediate();
  return paymentId;
}

/**
 * Atomically moves a payment from "authorized"/"approved" to "paying". Only one caller can win
 * (protects against double clicks and parallel retries). Re-checks the CURRENT rules first,
 * so e.g. an emergency stop also stops already-approved payments.
 */
export function claimForPayment(
  db: DB,
  id: string,
  now = Date.now(),
): { ok: true; row: PaymentRow } | { ok: false; reason: string } {
  return db.transaction((): { ok: true; row: PaymentRow } | { ok: false; reason: string } => {
    const row = getPayment(db, id);
    if (!row) return { ok: false, reason: "Unknown payment." };
    if (row.status !== "authorized" && row.status !== "approved") {
      return { ok: false, reason: `Payment is not ready to be paid (status: ${row.status}).` };
    }
    const agent = agentLimitContext(db, row.agent_id, now, id);
    const policy = agent.revoked
      ? { decision: "REJECTED" as const, rule: "agent_revoked", reason: "This agent's access token has been revoked." }
      : evaluate(
          { network: row.network, asset: row.asset, amount: row.amount, recipient: row.recipient, agentMaxAmount: row.agent_max_amount },
          {
            rules: getRules(db),
            allowlist: new Set(getAllowlist(db).map((a) => a.address)),
            spentLast24h: spentLast24h(db, now, undefined, id),
            spentToRecipientLast24h: spentLast24h(db, now, row.recipient, id),
            agent: agent.ctx,
          },
        );
    const stillOk = policy.decision === "ALLOWED_AUTONOMOUS" || (row.status === "approved" && policy.decision === "APPROVAL_REQUIRED");
    if (!stillOk) {
      setStatus(db, id, "rejected", now, "decision", { ...policy, status: "rejected", note: "re-check right before payment" });
      return { ok: false, reason: policy.reason };
    }
    setStatus(db, id, "paying", now, "paying", { from: row.status });
    return { ok: true, row: { ...row, status: "paying" } };
  }).immediate();
}

/** Status change + matching append-only event in one transaction. */
export function setStatus(
  db: DB,
  id: string,
  status: PaymentStatus,
  now: number,
  eventType: string,
  eventData: unknown,
  fields: { tx_hash?: string; merchant_response?: string; approved_at?: number } = {},
): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE payments SET status = ?, updated_at = ?,
         tx_hash = COALESCE(?, tx_hash), merchant_response = COALESCE(?, merchant_response), approved_at = COALESCE(?, approved_at)
       WHERE id = ?`,
    ).run(status, now, fields.tx_hash ?? null, fields.merchant_response ?? null, fields.approved_at ?? null, id);
    appendEvent(db, now, id, eventType, eventData);
  })();
}

export function logEvent(db: DB, paymentId: string | null, type: string, data: unknown, now = Date.now()): void {
  appendEvent(db, now, paymentId, type, data);
}

/**
 * Approve/decline from the password-protected dashboard (no link token needed, the admin session
 * is the proof). Same atomic one-time semantics: also burns the link token.
 */
export function adminDecide(db: DB, paymentId: string, decision: "approve" | "decline", actor: string, now = Date.now()): TokenCheck {
  return db.transaction((): TokenCheck => {
    expireStale(db, now);
    const row = getPayment(db, paymentId);
    if (!row) return { ok: false, reason: "Unknown payment." };
    if (row.status !== "pending_approval") return { ok: false, reason: `This payment is no longer waiting for approval (status: ${row.status}).` };
    db.prepare("UPDATE approval_tokens SET used_at = ? WHERE payment_id = ? AND used_at IS NULL").run(now, paymentId);
    if (decision === "approve") {
      setStatus(db, paymentId, "approved", now, "approved", { by: actor }, { approved_at: now });
    } else {
      setStatus(db, paymentId, "declined", now, "declined", { by: actor });
    }
    return { ok: true, row: getPayment(db, paymentId)! };
  }).immediate();
}
