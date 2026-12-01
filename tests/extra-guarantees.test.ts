/**
 * Remaining required guarantees that are not covered elsewhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import { payApproved, requestPayment, type PayDeps } from "../lib/pay";
import { DEFAULT_RULES } from "../lib/policy";
import { setStatus, updateRules } from "../lib/store";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  m.routes.set("/quote", { headers: [paymentRequired(offer({ amount: "10000" }))] });
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
  deps = { db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin], publicBaseUrl: "http://x", notify: async () => {} };
});
afterEach(async () => {
  await m.close();
  cleanup();
});

describe("maximum per payment beats an approval", () => {
  it("lowering the maximum after the approval stops the payment", async () => {
    const r = await requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    updateRules(db, { ...DEFAULT_RULES, autonomousLimit: u("0.10"), maxPerPayment: u("0.40") }, "admin");
    const after = await payApproved(deps, r.paymentId);
    expect(after.status).toBe("rejected");
    expect(after.ruleReason).toMatch(/cannot be approved/);
    expect(m.signatures).toHaveLength(0);
  });
});

describe("a merchant that takes the signature but reports an error", () => {
  it("cannot bypass the limits: the payment stays 'unconfirmed' and keeps counting", async () => {
    m.routes.set("/liar", { headers: [paymentRequired(offer({ amount: "100000" }))], rejectPaid: true }); // 0.10
    const { spentLast24h } = await import("../lib/store");
    const results = [];
    for (let i = 0; i < 40; i++) {
      results.push(await requestPayment(deps, { url: m.origin + "/liar", agentMaxAmount: u("1"), agentReason: "x" }));
    }
    const unconfirmed = results.filter((r) => r.status === "unconfirmed");
    expect(unconfirmed.length).toBe(30); // stops at the 3.00 per-recipient limit, exactly as if paid
    expect(results.at(-1)!.status).toBe("rejected");
    expect(spentLast24h(db, Date.now())).toBe(u("3.00"));
    expect(unconfirmed[0]!.ruleReason).toMatch(/could still be collected/);
  });
});

describe("request flood protection", () => {
  it("stops calling outside URLs after too many requests", async () => {
    const { MAX_REQUESTS_PER_WINDOW } = await import("../lib/pay");
    m.routes.set("/expensive", { headers: [paymentRequired(offer({ amount: "3000000" }))] });
    for (let i = 0; i < MAX_REQUESTS_PER_WINDOW; i++) {
      await requestPayment(deps, { url: m.origin + "/expensive", agentMaxAmount: u("5"), agentReason: "x" });
    }
    const callsBefore = m.requests.length;
    const r = await requestPayment(deps, { url: m.origin + "/expensive", agentMaxAmount: u("5"), agentReason: "x" });
    expect(r.status).toBe("rejected");
    expect(r.ruleReason).toMatch(/Too many payment requests/);
    expect(m.requests.length).toBe(callsBefore); // the merchant was not called
  });
});

describe("no private key in logs or database", () => {
  it("after a full payment the key appears nowhere in DB rows, events or console output", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k));
    await requestPayment(deps, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "x" });
    const r = await requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    await payApproved(deps, r.paymentId);
    const key = deps.agentPrivateKey.slice(2).toLowerCase();
    const dump = JSON.stringify(
      [db.prepare("SELECT * FROM payments").all(), db.prepare("SELECT * FROM events").all(), db.prepare("SELECT * FROM rule_changes").all()],
      (_k, v) => (typeof v === "bigint" ? v.toString() : v),
    ).toLowerCase();
    expect(dump).not.toContain(key);
    const printed = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n").toLowerCase();
    expect(printed).not.toContain(key);
    spies.forEach((s) => s.mockRestore());
  });
});

describe("start with a mainnet network id is refused", () => {
  it("the web app config throws at startup", async () => {
    const old = process.env.X402_NETWORK;
    process.env.X402_NETWORK = "eip155:8453";
    vi.resetModules();
    await expect(import("../next.config")).rejects.toThrow(/refuses to start/);
    process.env.X402_NETWORK = old;
    vi.resetModules();
  });

  it("the payment runtime throws", async () => {
    const old = process.env.X402_NETWORK;
    process.env.X402_NETWORK = "eip155:8453";
    await expect(requestPayment(deps, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "x" })).rejects.toThrow(/refuses to start/);
    process.env.X402_NETWORK = old;
    expect(m.requests).toHaveLength(0);
  });
});
