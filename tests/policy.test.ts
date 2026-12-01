import { describe, expect, it } from "vitest";
import { ALLOWED_NETWORK, USDC_ADDRESS } from "../lib/config";
import { DEFAULT_RULES, evaluate, validateRules, type PaymentRequest, type PolicyContext, type Rules } from "../lib/policy";
import { parseUsdc as u } from "../lib/money";

const MERCHANT = "0x9ca07afc39c10fc2c3341cd640f8e1d3abd2ea10";
const STRANGER = "0xe89ceb82c0dd0a7d25b8fd08897c44919fc922cf";

function req(over: Partial<PaymentRequest> = {}): PaymentRequest {
  return { network: ALLOWED_NETWORK, asset: USDC_ADDRESS, amount: u("0.01"), recipient: MERCHANT, agentMaxAmount: u("1"), ...over };
}
function ctx(over: Partial<PolicyContext> = {}, rules: Partial<Rules> = {}): PolicyContext {
  return { rules: { ...DEFAULT_RULES, ...rules }, allowlist: new Set([MERCHANT]), spentLast24h: 0n, spentToRecipientLast24h: 0n, ...over };
}

describe("policy engine", () => {
  it("pays small amounts to an allowlisted recipient autonomously", () => {
    expect(evaluate(req(), ctx()).decision).toBe("ALLOWED_AUTONOMOUS");
    expect(evaluate(req({ amount: u("0.10") }), ctx()).decision).toBe("ALLOWED_AUTONOMOUS"); // limit is inclusive
  });

  it("needs approval above the autonomous limit", () => {
    const r = evaluate(req({ amount: u("0.50") }), ctx());
    expect(r.decision).toBe("APPROVAL_REQUIRED");
    expect(r.reason).toContain("0.10 USDC");
  });

  it('always needs approval in "always ask" mode, even for tiny amounts', () => {
    expect(evaluate(req({ amount: 1n }), ctx({}, { mode: "always_ask" })).decision).toBe("APPROVAL_REQUIRED");
  });

  it("rejects above the maximum per payment — approval impossible", () => {
    const r = evaluate(req({ amount: u("3.00"), agentMaxAmount: u("5") }), ctx());
    expect(r.decision).toBe("REJECTED");
    expect(r.rule).toBe("max_per_payment");
    expect(r.reason).toContain("cannot be approved");
    // even in always_ask mode and for a stranger it stays rejected
    expect(evaluate(req({ amount: u("3.00"), agentMaxAmount: u("5"), recipient: STRANGER }), ctx({}, { mode: "always_ask" })).decision).toBe("REJECTED");
  });

  it("rejects when the daily limit would be exceeded (paid + pending)", () => {
    const r = evaluate(req({ amount: u("0.10") }), ctx({ spentLast24h: u("4.95") }));
    expect(r.decision).toBe("REJECTED");
    expect(r.reason).toBe(
      "Daily limit of 5.00 USDC (testnet) would be exceeded (already used in the last 24 hours incl. pending: 4.95 USDC (testnet)).",
    );
    expect(evaluate(req({ amount: u("0.05") }), ctx({ spentLast24h: u("4.95") })).decision).toBe("ALLOWED_AUTONOMOUS");
  });

  it("rejects when the per-recipient daily limit would be exceeded", () => {
    const r = evaluate(req({ amount: u("0.10") }), ctx({ spentLast24h: u("2.95"), spentToRecipientLast24h: u("2.95") }));
    expect(r.decision).toBe("REJECTED");
    expect(r.rule).toBe("recipient_daily_limit");
  });

  it("never pays an unknown recipient autonomously", () => {
    const r = evaluate(req({ amount: 1n, recipient: STRANGER }), ctx());
    expect(r.decision).toBe("APPROVAL_REQUIRED");
    expect(evaluate(req({ recipient: STRANGER }), ctx({}, { unknownRecipient: "reject" })).decision).toBe("REJECTED");
  });

  it("compares addresses case-insensitively", () => {
    expect(evaluate(req({ recipient: MERCHANT.toUpperCase().replace("0X", "0x") }), ctx()).decision).toBe("ALLOWED_AUTONOMOUS");
  });

  it.each(["eip155:8453", "eip155:1", "solana:abc", ""])("rejects wrong network %j", (network) => {
    expect(evaluate(req({ network }), ctx()).rule).toBe("network");
  });

  it("rejects a wrong asset", () => {
    const r = evaluate(req({ asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }), ctx()); // mainnet USDC
    expect(r.decision).toBe("REJECTED");
    expect(r.rule).toBe("asset");
  });

  it("rejects zero/negative amounts and amounts above the agent's maximum", () => {
    expect(evaluate(req({ amount: 0n }), ctx()).decision).toBe("REJECTED");
    expect(evaluate(req({ amount: -5n }), ctx()).decision).toBe("REJECTED");
    expect(evaluate(req({ amount: u("0.06"), agentMaxAmount: u("0.05") }), ctx()).rule).toBe("agent_max_amount");
  });

  it("emergency stop rejects everything", () => {
    for (const amount of [1n, u("0.01"), u("0.50")]) {
      const r = evaluate(req({ amount }), ctx({}, { mode: "stopped" }));
      expect(r.decision).toBe("REJECTED");
      expect(r.rule).toBe("emergency_stop");
    }
  });

  it("is deterministic", () => {
    const a = evaluate(req({ amount: u("0.5") }), ctx());
    const b = evaluate(req({ amount: u("0.5") }), ctx());
    expect(a).toEqual(b);
  });
});

describe("rule validation", () => {
  it("accepts the defaults", () => expect(validateRules(DEFAULT_RULES)).toBeNull());
  it("rejects inconsistent limits", () => {
    expect(validateRules({ ...DEFAULT_RULES, autonomousLimit: u("3") })).toMatch(/Autonomous limit/);
    expect(validateRules({ ...DEFAULT_RULES, maxPerPayment: u("6") })).toMatch(/Maximum per payment/);
    expect(validateRules({ ...DEFAULT_RULES, perRecipientDailyLimit: u("6") })).toMatch(/per recipient/);
    expect(validateRules({ ...DEFAULT_RULES, dailyLimit: 0n })).not.toBeNull();
    expect(validateRules({ ...DEFAULT_RULES, mode: "yolo" as never })).not.toBeNull();
  });
});
