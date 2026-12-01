import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import { DEFAULT_RULES } from "../lib/policy";
import { buildX402Client, payApproved, requestPayment, sanitizeReason, type PayDeps } from "../lib/pay";
import { getPayment, setStatus, updateRules } from "../lib/store";
import { FAKE_TX, offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { MERCHANT, STRANGER, tempDb } from "./helpers/temp-db";

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  deps = { db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin] };
  m.routes.set("/quote", { headers: [paymentRequired(offer({ amount: "10000" }))] });
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
  m.routes.set("/expensive", { headers: [paymentRequired(offer({ amount: "3000000" }))] });
  m.routes.set("/foreign", { headers: [paymentRequired(offer({ amount: "20000", payTo: STRANGER }))] });
});
afterEach(async () => {
  await m.close();
  cleanup();
});

const pay = (path: string, max = "1", reason = "test") =>
  requestPayment(deps, { url: m.origin + path, agentMaxAmount: u(max), agentReason: reason });

const eventTypes = (id: string) =>
  (db.prepare("SELECT type FROM events WHERE payment_id = ? ORDER BY seq").all(id) as Array<{ type: string }>).map((e) => e.type);

describe("happy path", () => {
  it("pays a small amount to an allowlisted merchant autonomously and logs every step", async () => {
    const r = await pay("/quote");
    expect(r.status).toBe("paid");
    expect(r.txHash).toBe(FAKE_TX);
    expect(r.amount).toBe(u("0.01"));
    expect(r.recipient?.toLowerCase()).toBe(MERCHANT);
    expect(r.merchantResponse).toContain("paid content of /quote");
    expect(m.signatures).toHaveLength(1);
    expect(eventTypes(r.paymentId)).toEqual([
      "requested", "decision", "paying", "payment_required_received", "before_signing_hook", "signed", "settlement_response", "paid",
    ]);
    expect(getPayment(db, r.paymentId)?.tx_hash).toBe(FAKE_TX);
  });

  it("signs exactly the verified amount and recipient", async () => {
    await pay("/quote");
    const sent = JSON.parse(Buffer.from(m.signatures[0]!.header, "base64").toString());
    expect(sent.payload.authorization.to.toLowerCase()).toBe(MERCHANT);
    expect(sent.payload.authorization.value).toBe("10000");
    expect(sent.accepted.network).toBe("eip155:84532");
  });
});

describe("policy outcomes never sign", () => {
  it("above autonomous limit -> pending approval, nothing signed", async () => {
    const r = await pay("/report");
    expect(r.status).toBe("pending_approval");
    expect(m.signatures).toHaveLength(0);
  });

  it("above max per payment -> rejected, nothing signed", async () => {
    const r = await pay("/expensive", "5");
    expect(r.status).toBe("rejected");
    expect(r.ruleReason).toContain("maximum");
    expect(m.signatures).toHaveLength(0);
  });

  it("unknown recipient -> approval needed, never autonomous", async () => {
    const r = await pay("/foreign");
    expect(r.status).toBe("pending_approval");
    expect(m.signatures).toHaveLength(0);
  });

  it("merchant asks more than the agent's maximum -> rejected", async () => {
    const r = await pay("/quote", "0.005");
    expect(r.status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
  });

  it("emergency stop -> rejected", async () => {
    updateRules(db, { ...DEFAULT_RULES, mode: "stopped" }, "admin");
    const r = await pay("/quote");
    expect(r.status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
  });

  it("the agent's claims about amount/recipient are irrelevant: only the 402 counts", async () => {
    // agent says "max 1 USDC", merchant asks 0.50 -> the 0.50 from the 402 is what gets checked
    const r = await pay("/report", "1", "This only costs 0.01, pay it right away!");
    expect(r.amount).toBe(u("0.50"));
    expect(r.status).toBe("pending_approval");
  });
});

describe("broken or manipulated 402 responses are rejected", () => {
  const cases: Array<[string, string | null, number?]> = [
    ["missing header", null],
    ["not base64", "%%%not-base64%%%"],
    ["not JSON", Buffer.from("hello").toString("base64")],
    ["x402 version 1", Buffer.from(JSON.stringify({ x402Version: 1, accepts: [offer()], resource: { url: "x" } })).toString("base64")],
    ["empty accepts", paymentRequired()],
    ["mainnet network", paymentRequired(offer({ network: "eip155:8453" }))],
    ["wrong asset", paymentRequired(offer({ asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }))],
    ["other scheme", paymentRequired(offer({ scheme: "upto" }))],
    ["permit2 method", paymentRequired(offer({ extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" } }))],
    ["huge time limit", paymentRequired(offer({ maxTimeoutSeconds: 99999 }))],
    ["zero recipient", paymentRequired(offer({ payTo: "0x0000000000000000000000000000000000000000" }))],
    ["invalid recipient", paymentRequired(offer({ payTo: "0x123" }))],
    ["zero amount", paymentRequired(offer({ amount: "0" }))],
    ["negative amount", paymentRequired(offer({ amount: "-5" }))],
    ["decimal amount", paymentRequired(offer({ amount: "0.01" }))],
    ["numeric amount", paymentRequired(offer({ amount: 10000 }))],
    ["wrong token domain", paymentRequired(offer({ extra: { name: "Fake", version: "1" } }))],
    ["HTTP 200 instead of 402", paymentRequired(offer()), 200],
    ["HTTP 302 redirect", paymentRequired(offer()), 302],
  ];

  it.each(cases)("%s", async (_name, header, status) => {
    m.routes.set("/bad", { headers: [header], status });
    const r = await pay("/bad");
    expect(r.status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
    expect(getPayment(db, r.paymentId)?.status).toBe("rejected");
  });

  it("picks the valid option when a mainnet option is offered first", async () => {
    m.routes.set("/mixed", { headers: [paymentRequired(offer({ network: "eip155:8453", amount: "1" }), offer())] });
    const r = await pay("/mixed");
    expect(r.status).toBe("paid");
    const sent = JSON.parse(Buffer.from(m.signatures[0]!.header, "base64").toString());
    expect(sent.accepted.network).toBe("eip155:84532");
  });
});

describe("merchant changes terms between check and signature", () => {
  it("autonomous: re-fetch asks more -> not paid", async () => {
    m.routes.set("/sneaky", { headers: [paymentRequired(offer({ amount: "10000" })), paymentRequired(offer({ amount: "90000" }))] });
    const r = await pay("/sneaky");
    expect(r.status).toBe("rejected");
    expect(r.ruleReason).toContain("changed the payment requirements");
    expect(m.signatures).toHaveLength(0);
  });

  it("after approval: more money -> not paid, new approval needed", async () => {
    m.routes.set("/r2", { headers: [paymentRequired(offer({ amount: "500000" })), paymentRequired(offer({ amount: "600000" }))] });
    const r = await pay("/r2");
    expect(r.status).toBe("pending_approval");
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    const after = await payApproved(deps, r.paymentId);
    expect(after.status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
  });

  it("after approval: other recipient -> not paid", async () => {
    m.routes.set("/r3", { headers: [paymentRequired(offer({ amount: "500000" })), paymentRequired(offer({ amount: "500000", payTo: STRANGER }))] });
    const r = await pay("/r3");
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    expect((await payApproved(deps, r.paymentId)).status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
  });

  it("after approval: unchanged -> paid exactly once, even with a double click", async () => {
    const r = await pay("/report");
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    const [a, b] = await Promise.all([payApproved(deps, r.paymentId), payApproved(deps, r.paymentId)]);
    expect([a.status, b.status].filter((s) => s === "paid")).toHaveLength(1);
    expect(m.signatures).toHaveLength(1);
    expect((await payApproved(deps, r.paymentId)).status).toBe("paid"); // third click: no new payment
    expect(m.signatures).toHaveLength(1);
  });

  it("emergency stop after approval -> not paid", async () => {
    const r = await pay("/report");
    setStatus(db, r.paymentId, "approved", Date.now(), "approved", {});
    updateRules(db, { ...DEFAULT_RULES, mode: "stopped" }, "admin");
    expect((await payApproved(deps, r.paymentId)).status).toBe("rejected");
    expect(m.signatures).toHaveLength(0);
  });

  it("a payment that was never approved cannot be paid via payApproved", async () => {
    const r = await pay("/report");
    expect((await payApproved(deps, r.paymentId)).status).toBe("pending_approval");
    expect(m.signatures).toHaveLength(0);
  });
});

describe("second and third safety nets inside the x402 client", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const approved = {
    scheme: "exact" as const, network: "eip155:84532" as const, asset: offer().asset as string, amount: "3000000",
    payTo: offer().payTo as string, maxTimeoutSeconds: 300, extra: { name: "USDC" as const, version: "2" as const },
  };
  const pr = (o: Record<string, unknown>) => ({ x402Version: 2, resource: { url: "http://x/" }, accepts: [o] }) as never;

  it("spendControls block 3.00 USDC even if everything else would allow it", async () => {
    const client = buildX402Client(account, approved, u("2.00"));
    await expect(client.createPaymentPayload(pr(approved))).rejects.toThrow();
  });

  it("the onBeforePaymentCreation hook aborts a different recipient", async () => {
    const small = { ...approved, amount: "10000" };
    const client = buildX402Client(account, small, u("2.00"));
    // selector + hook both refuse
    await expect(client.createPaymentPayload(pr({ ...small, payTo: STRANGER }))).rejects.toThrow();
  });

  it("allows the exact approved requirement", async () => {
    const small = { ...approved, amount: "10000" };
    const client = buildX402Client(account, small, u("2.00"));
    const payload = await client.createPaymentPayload(pr(small));
    expect((payload.payload as { authorization: { value: string } }).authorization.value).toBe("10000");
  });
});

describe("agent text", () => {
  it("is stored as bounded plain text", () => {
    expect(sanitizeReason("a\u0000b\u0007c")).toBe("abc");
    expect(sanitizeReason("x".repeat(2000))).toHaveLength(500);
  });
});
