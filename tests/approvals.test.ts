import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import { approvalUrl, type ApprovalNotice } from "../lib/notify";
import { payApproved, requestPayment, type PayDeps } from "../lib/pay";
import {
  APPROVAL_TTL_MS, MAX_APPROVAL_REQUESTS_PER_HOUR, checkApprovalToken, decideApproval, expireStale, getPayment, spentLast24h,
} from "../lib/store";
import { isSameOriginRequest } from "../lib/web-security";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;
let notices: ApprovalNotice[];
let clock: number;

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  notices = [];
  clock = 1_900_000_000_000;
  deps = {
    db,
    agentPrivateKey: generatePrivateKey(),
    allowedLocalOrigins: [m.origin],
    publicBaseUrl: "http://192.168.1.50:3000",
    notify: async (n) => void notices.push(n),
    now: () => clock,
  };
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
});
afterEach(async () => {
  await m.close();
  cleanup();
});

const askApproval = () => requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "need report" });
const tokenOf = (n: ApprovalNotice) => new URL(n.approvalUrl).searchParams.get("t")!;
const jsonSafe = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

describe("approval request", () => {
  it("sends exactly one push with the link; the agent-facing result never contains token or link", async () => {
    const r = await askApproval();
    expect(r.status).toBe("pending_approval");
    expect(notices).toHaveLength(1);
    const token = tokenOf(notices[0]!);
    expect(token.length).toBeGreaterThanOrEqual(43); // >= 256 bit
    expect(notices[0]!.approvalUrl).toBe(`http://192.168.1.50:3000/approve/${r.paymentId}?t=${token}`);
    const out = jsonSafe(r);
    expect(out).not.toContain(token);
    expect(out).not.toContain("/approve/");
    expect(out).not.toContain("t=");
  });

  it("stores only a hash of the token — the token itself is nowhere in the database", async () => {
    await askApproval();
    const token = tokenOf(notices[0]!);
    const dump = jsonSafe([
      db.prepare("SELECT * FROM payments").all(),
      db.prepare("SELECT * FROM events").all(),
      db.prepare("SELECT * FROM approval_tokens").all(),
    ]);
    expect(dump).not.toContain(token);
  });

  it("a failed push is logged; the payment simply stays pending", async () => {
    deps.notify = async () => {
      throw new Error("ntfy down");
    };
    const r = await askApproval();
    expect(r.status).toBe("pending_approval");
    const types = (db.prepare("SELECT type FROM events WHERE payment_id = ?").all(r.paymentId) as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain("notification_failed");
  });

  it(`allows at most ${MAX_APPROVAL_REQUESTS_PER_HOUR} approval requests per hour`, async () => {
    const results = [];
    for (let i = 0; i < MAX_APPROVAL_REQUESTS_PER_HOUR + 2; i++) results.push(await askApproval());
    expect(results.filter((r) => r.status === "pending_approval")).toHaveLength(MAX_APPROVAL_REQUESTS_PER_HOUR);
    const last = results.at(-1)!;
    expect(last.status).toBe("rejected");
    expect(last.ruleReason).toMatch(/Too many approval requests/);
    expect(notices).toHaveLength(MAX_APPROVAL_REQUESTS_PER_HOUR);
    clock += 61 * 60 * 1000;
    expect((await askApproval()).status).toBe("pending_approval");
  });
});

describe("tokens", () => {
  it("wrong, missing, malformed or foreign tokens are refused", async () => {
    const a = await askApproval();
    const b = await askApproval();
    const tokenA = tokenOf(notices[0]!);
    for (const bad of ["", "x", "A".repeat(43), tokenA + "x", null, 12345, tokenA.toUpperCase()]) {
      expect(checkApprovalToken(db, a.paymentId, bad, clock).ok).toBe(false);
    }
    expect(decideApproval(db, b.paymentId, tokenA, "approve", clock).ok).toBe(false); // token of A cannot approve B
    expect(getPayment(db, b.paymentId)?.status).toBe("pending_approval");
  });

  it("viewing the page does not use up the token", async () => {
    const r = await askApproval();
    const token = tokenOf(notices[0]!);
    expect(checkApprovalToken(db, r.paymentId, token, clock).ok).toBe(true);
    expect(checkApprovalToken(db, r.paymentId, token, clock).ok).toBe(true);
  });

  it("a token works exactly once", async () => {
    const r = await askApproval();
    const token = tokenOf(notices[0]!);
    expect(decideApproval(db, r.paymentId, token, "approve", clock).ok).toBe(true);
    const again = decideApproval(db, r.paymentId, token, "approve", clock);
    expect(again.ok).toBe(false);
    expect(decideApproval(db, r.paymentId, token, "decline", clock).ok).toBe(false);
  });

  it("an expired request is declined automatically and the token stops working", async () => {
    const r = await askApproval();
    const token = tokenOf(notices[0]!);
    expect(spentLast24h(db, clock)).toBe(u("0.50"));
    clock += APPROVAL_TTL_MS + 1;
    const check = checkApprovalToken(db, r.paymentId, token, clock);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toMatch(/expired/);
    expect(getPayment(db, r.paymentId)?.status).toBe("expired");
    expect(decideApproval(db, r.paymentId, token, "approve", clock).ok).toBe(false);
    expect(spentLast24h(db, clock)).toBe(0n);
  });

  it("expireStale runs on its own as well", async () => {
    const r = await askApproval();
    expect(expireStale(db, clock + APPROVAL_TTL_MS + 1)).toBe(1);
    expect(getPayment(db, r.paymentId)?.status).toBe("expired");
  });
});

describe("decision -> payment", () => {
  it("approve + pay: paid exactly once", async () => {
    const r = await askApproval();
    expect(decideApproval(db, r.paymentId, tokenOf(notices[0]!), "approve", clock).ok).toBe(true);
    const paid = await payApproved(deps, r.paymentId);
    expect(paid.status).toBe("paid");
    expect(m.signatures).toHaveLength(1);
  });

  it("double click: two simultaneous approvals -> one wins, one payment", async () => {
    const r = await askApproval();
    const token = tokenOf(notices[0]!);
    const results = [decideApproval(db, r.paymentId, token, "approve", clock), decideApproval(db, r.paymentId, token, "approve", clock)];
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    await Promise.all([payApproved(deps, r.paymentId), payApproved(deps, r.paymentId)]);
    expect(m.signatures).toHaveLength(1);
  });

  it("decline: nothing is ever paid for this payment", async () => {
    const r = await askApproval();
    expect(decideApproval(db, r.paymentId, tokenOf(notices[0]!), "decline", clock).ok).toBe(true);
    expect(getPayment(db, r.paymentId)?.status).toBe("declined");
    expect((await payApproved(deps, r.paymentId)).status).toBe("declined");
    expect(m.signatures).toHaveLength(0);
  });
});

describe("CSRF / origin check", () => {
  const base = "http://192.168.1.50:3000";
  const h = (o: Record<string, string>) => new Headers(o);
  it("accepts our own origin", () => {
    expect(isSameOriginRequest(h({ origin: base, host: "192.168.1.50:3000", "sec-fetch-site": "same-origin" }), base)).toBe(true);
    expect(isSameOriginRequest(h({ origin: "https://abc.trycloudflare.com", host: "abc.trycloudflare.com" }), base)).toBe(true);
  });
  it("refuses foreign or missing origins", () => {
    expect(isSameOriginRequest(h({ origin: "https://evil.example", host: "192.168.1.50:3000" }), base)).toBe(false);
    expect(isSameOriginRequest(h({ host: "192.168.1.50:3000" }), base)).toBe(false);
    expect(isSameOriginRequest(h({ origin: "null", host: "192.168.1.50:3000" }), base)).toBe(false);
    expect(isSameOriginRequest(h({ origin: base, host: "192.168.1.50:3000", "sec-fetch-site": "cross-site" }), base)).toBe(false);
  });
});

describe("approval link", () => {
  it("is built from PUBLIC_BASE_URL and encodes the token", () => {
    expect(approvalUrl("https://x.example/", "pay_1", "a+b")).toBe("https://x.example/approve/pay_1?t=a%2Bb");
    expect(() => approvalUrl("javascript:alert(1)", "pay_1", "t")).toThrow();
  });
});
