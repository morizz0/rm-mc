import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_NETWORK, USDC_ADDRESS } from "../lib/config";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import { DEFAULT_RULES } from "../lib/policy";
import {
  APPROVAL_TTL_MS, DAY_MS, addToAllowlist, ensureDefaults, evaluateAndReserve, getAllowlist, getRules,
  spentLast24h, updateRules, type ReserveInput,
} from "../lib/store";
import { MERCHANT, STRANGER, tempDb } from "./helpers/temp-db";

const T0 = 1_800_000_000_000;

function input(over: Partial<ReserveInput> = {}): ReserveInput {
  return {
    network: ALLOWED_NETWORK, asset: USDC_ADDRESS, amount: u("0.10"), recipient: MERCHANT, agentMaxAmount: u("1"),
    url: "http://localhost:4021/quote", agentReason: "test", requirement: { test: true }, ...over,
  };
}

let db: DB;
let cleanup: () => void;
beforeEach(() => ({ db, cleanup } = tempDb()));
afterEach(() => cleanup());

describe("defaults", () => {
  it("creates the demo defaults and the merchant allowlist entry once", () => {
    expect(getRules(db)).toEqual(DEFAULT_RULES);
    expect(getAllowlist(db).map((a) => a.address)).toEqual([MERCHANT]);
    ensureDefaults(db, STRANGER); // second call must not change anything
    expect(getAllowlist(db).map((a) => a.address)).toEqual([MERCHANT]);
  });
});

describe("split-payment trick", () => {
  it("many small payments to one merchant stop at the per-recipient limit (3.00)", () => {
    let paid = 0;
    for (let i = 0; i < 40; i++) {
      const r = evaluateAndReserve(db, input(), T0 + i);
      if (r.status === "authorized") paid++;
      else expect(r.policy.rule).toBe("recipient_daily_limit");
    }
    expect(paid).toBe(30); // 30 x 0.10 = 3.00
    expect(spentLast24h(db, T0 + 100, MERCHANT)).toBe(u("3.00"));
  });

  it("many small payments across merchants stop at the daily limit (5.00)", () => {
    const merchants = [MERCHANT, "0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
    for (const m of merchants.slice(1)) addToAllowlist(db, m, "m", "test", T0);
    let paid = 0;
    for (let i = 0; i < 90; i++) {
      const r = evaluateAndReserve(db, input({ recipient: merchants[i % 3]! }), T0 + i);
      if (r.status === "authorized") paid++;
    }
    expect(paid).toBe(50); // 50 x 0.10 = 5.00
    expect(spentLast24h(db, T0 + 100)).toBe(u("5.00"));
  });
});

describe("what counts against the limits", () => {
  it("pending approvals count; expired ones and rejected ones do not", () => {
    const pending = evaluateAndReserve(db, input({ amount: u("0.50") }), T0);
    expect(pending.status).toBe("pending_approval");
    expect(pending.approvalExpiresAt).toBe(T0 + APPROVAL_TTL_MS);
    expect(spentLast24h(db, T0 + 1)).toBe(u("0.50"));
    expect(spentLast24h(db, T0 + APPROVAL_TTL_MS + 1)).toBe(0n); // expired

    const rejected = evaluateAndReserve(db, input({ amount: u("3.00"), agentMaxAmount: u("5") }), T0);
    expect(rejected.status).toBe("rejected");
    expect(spentLast24h(db, T0 + 1)).toBe(u("0.50"));
  });

  it("uses a rolling 24-hour window", () => {
    evaluateAndReserve(db, input(), T0);
    expect(spentLast24h(db, T0 + DAY_MS - 1)).toBe(u("0.10"));
    expect(spentLast24h(db, T0 + DAY_MS)).toBe(0n);
  });

  it("unknown recipient is recorded as pending approval, never authorized", () => {
    const r = evaluateAndReserve(db, input({ amount: 1n, recipient: STRANGER }), T0);
    expect(r.status).toBe("pending_approval");
  });
});

describe("emergency stop", () => {
  it("rejects everything once activated", () => {
    updateRules(db, { ...DEFAULT_RULES, mode: "stopped" }, "admin", T0);
    const r = evaluateAndReserve(db, input({ amount: 1n }), T0);
    expect(r.status).toBe("rejected");
    expect(r.policy.rule).toBe("emergency_stop");
  });
});

describe("audit trail", () => {
  it("logs every request and decision; the log cannot be changed or deleted", () => {
    const r = evaluateAndReserve(db, input(), T0);
    const events = db.prepare("SELECT type FROM events WHERE payment_id = ? ORDER BY seq").all(r.paymentId) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toEqual(["requested", "decision"]);
    expect(() => db.prepare("UPDATE events SET type = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM events").run()).toThrow(/append-only/);
  });

  it("logs rule changes (who, when, old -> new) and refuses invalid rules", () => {
    updateRules(db, { ...DEFAULT_RULES, autonomousLimit: u("0.20") }, "admin", T0);
    const last = db.prepare("SELECT actor, at, old_json, new_json FROM rule_changes ORDER BY seq DESC LIMIT 1").get() as {
      actor: string; at: bigint; old_json: string; new_json: string;
    };
    expect(last.actor).toBe("admin");
    expect(Number(last.at)).toBe(T0);
    expect(JSON.parse(last.old_json).autonomousLimit).toBe("100000");
    expect(JSON.parse(last.new_json).autonomousLimit).toBe("200000");
    expect(() => updateRules(db, { ...DEFAULT_RULES, autonomousLimit: u("9") }, "admin")).toThrow();
    expect(() => db.prepare("DELETE FROM rule_changes").run()).toThrow(/append-only/);
  });
});
