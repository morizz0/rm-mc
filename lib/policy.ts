/**
 * rm/mc policy engine — pure, deterministic code. No AI, no I/O, no clock.
 * Same input => same output. Every caller gets exactly one of three decisions,
 * always with a human-readable English reason.
 */
import { ALLOWED_NETWORK, USDC_ADDRESS } from "./config";
import { formatUsdc } from "./money";

export type Mode = "always_ask" | "autonomous" | "stopped";
export type UnknownRecipientPolicy = "approval" | "reject";
export type Decision = "ALLOWED_AUTONOMOUS" | "APPROVAL_REQUIRED" | "REJECTED";

export type Rules = {
  mode: Mode;
  /** Payments up to and including this amount are paid automatically in "autonomous" mode. */
  autonomousLimit: bigint;
  /** Hard cap per payment. Above this: always rejected, approval impossible. */
  maxPerPayment: bigint;
  /** Rolling 24 hours, counting paid AND pending payments. */
  dailyLimit: bigint;
  /** Rolling 24 hours per recipient, counting paid AND pending payments. */
  perRecipientDailyLimit: bigint;
  /** What happens with recipients that are not on the allowlist. Never autonomous. */
  unknownRecipient: UnknownRecipientPolicy;
};

/** The payment as determined by the SERVER from the verified 402 response — never from the agent. */
export type PaymentRequest = {
  network: string;
  asset: string;
  amount: bigint;
  recipient: string;
  /** Maximum the agent said it is willing to pay. */
  agentMaxAmount: bigint;
};

export type PolicyContext = {
  rules: Rules;
  /** Lower-case addresses on the allowlist. */
  allowlist: ReadonlySet<string>;
  /** Sum of paid + pending payments in the last 24 hours (all recipients). */
  spentLast24h: bigint;
  /** Sum of paid + pending payments in the last 24 hours to this recipient. */
  spentToRecipientLast24h: bigint;
  /** The asking agent's own optional 24h limit (in addition to the global limits). */
  agent?: { name: string; dailyLimit: bigint | null; spentLast24h: bigint } | null;
};

export type PolicyResult = {
  decision: Decision;
  /** Short machine id of the rule that decided. */
  rule: string;
  /** Plain-English explanation for humans. */
  reason: string;
};

export const DEFAULT_RULES: Rules = {
  mode: "autonomous",
  autonomousLimit: 100_000n, // 0.10 USDC
  maxPerPayment: 2_000_000n, // 2.00 USDC
  dailyLimit: 5_000_000n, // 5.00 USDC
  perRecipientDailyLimit: 3_000_000n, // 3.00 USDC
  unknownRecipient: "approval",
};

const reject = (rule: string, reason: string): PolicyResult => ({ decision: "REJECTED", rule, reason });
const ask = (rule: string, reason: string): PolicyResult => ({ decision: "APPROVAL_REQUIRED", rule, reason });

export function evaluate(req: PaymentRequest, ctx: PolicyContext): PolicyResult {
  const { rules } = ctx;
  const recipient = req.recipient.toLowerCase();

  // 1. Emergency stop beats everything.
  if (rules.mode === "stopped") {
    return reject("emergency_stop", "Emergency stop is active: all payments are blocked.");
  }

  // 2. Only the allowed network and asset.
  if (req.network !== ALLOWED_NETWORK) {
    return reject("network", `Network "${req.network}" is not allowed. Only Base Sepolia (${ALLOWED_NETWORK}) is allowed.`);
  }
  if (req.asset.toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
    return reject("asset", `Asset ${req.asset} is not allowed. Only test USDC (${USDC_ADDRESS}) is allowed.`);
  }

  // 3. Sanity checks on the amount.
  if (req.amount <= 0n) {
    return reject("invalid_amount", "The requested amount must be greater than zero.");
  }
  if (req.agentMaxAmount <= 0n || req.amount > req.agentMaxAmount) {
    return reject(
      "agent_max_amount",
      `The merchant asks for ${formatUsdc(req.amount)}, which is more than the agent's maximum of ${formatUsdc(req.agentMaxAmount)}.`,
    );
  }

  // 4. Hard cap per payment — cannot be approved.
  if (req.amount > rules.maxPerPayment) {
    return reject(
      "max_per_payment",
      `${formatUsdc(req.amount)} is above the maximum of ${formatUsdc(rules.maxPerPayment)} per payment. This cannot be approved.`,
    );
  }

  // 5. Rolling 24h limits (count paid + pending, so splitting a big payment does not help).
  if (ctx.spentLast24h + req.amount > rules.dailyLimit) {
    return reject(
      "daily_limit",
      `Daily limit of ${formatUsdc(rules.dailyLimit)} would be exceeded ` +
        `(already used in the last 24 hours incl. pending: ${formatUsdc(ctx.spentLast24h)}).`,
    );
  }
  const agent = ctx.agent;
  if (agent && agent.dailyLimit !== null && agent.spentLast24h + req.amount > agent.dailyLimit) {
    return reject(
      "agent_daily_limit",
      `The daily limit of ${formatUsdc(agent.dailyLimit)} for agent "${agent.name}" would be exceeded ` +
        `(already used in the last 24 hours incl. pending: ${formatUsdc(agent.spentLast24h)}).`,
    );
  }
  if (ctx.spentToRecipientLast24h + req.amount > rules.perRecipientDailyLimit) {
    return reject(
      "recipient_daily_limit",
      `Daily limit of ${formatUsdc(rules.perRecipientDailyLimit)} for this recipient would be exceeded ` +
        `(already used in the last 24 hours incl. pending: ${formatUsdc(ctx.spentToRecipientLast24h)}).`,
    );
  }

  // 6. Unknown recipients are NEVER paid autonomously.
  if (!ctx.allowlist.has(recipient)) {
    return rules.unknownRecipient === "reject"
      ? reject("unknown_recipient", `Recipient ${req.recipient} is not on the allowlist. Unknown recipients are rejected.`)
      : ask("unknown_recipient", `Recipient ${req.recipient} is not on the allowlist. Unknown recipients always need your approval.`);
  }

  // 7. Mode.
  if (rules.mode === "always_ask") {
    return ask("always_ask", 'Mode is "always ask": every payment needs your approval.');
  }
  if (req.amount > rules.autonomousLimit) {
    return ask(
      "autonomous_limit",
      `${formatUsdc(req.amount)} is above the autonomous limit of ${formatUsdc(rules.autonomousLimit)}. Your approval is needed.`,
    );
  }

  return {
    decision: "ALLOWED_AUTONOMOUS",
    rule: "autonomous_limit",
    reason: `${formatUsdc(req.amount)} to an allowlisted recipient is within the autonomous limit of ${formatUsdc(rules.autonomousLimit)}.`,
  };
}

/** Validates a full rule set (used when the dashboard saves rules). Returns an error message or null. */
export function validateRules(r: Rules): string | null {
  if (!["always_ask", "autonomous", "stopped"].includes(r.mode)) return "Unknown mode.";
  if (!["approval", "reject"].includes(r.unknownRecipient)) return "Unknown setting for unknown recipients.";
  for (const [name, v] of [
    ["Autonomous limit", r.autonomousLimit],
    ["Maximum per payment", r.maxPerPayment],
    ["Daily limit", r.dailyLimit],
    ["Daily limit per recipient", r.perRecipientDailyLimit],
  ] as const) {
    if (typeof v !== "bigint" || v < 0n) return `${name} must be a non-negative amount.`;
  }
  if (r.maxPerPayment <= 0n || r.dailyLimit <= 0n || r.perRecipientDailyLimit <= 0n) {
    return "Limits must be greater than zero.";
  }
  if (r.autonomousLimit > r.maxPerPayment) return "Autonomous limit cannot be higher than the maximum per payment.";
  if (r.maxPerPayment > r.dailyLimit) return "Maximum per payment cannot be higher than the daily limit.";
  if (r.perRecipientDailyLimit > r.dailyLimit) return "Daily limit per recipient cannot be higher than the daily limit.";
  return null;
}
