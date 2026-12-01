/**
 * Automatic reconciliation of "unconfirmed" payments against the blockchain (fake chain reader).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import type { Address, Hex } from "viem";
import { runAdminAction } from "../lib/admin";
import type { DB } from "../lib/db";
import { toolGetPaymentStatus } from "../lib/mcp";
import { parseUsdc as u } from "../lib/money";
import { requestPayment, type PayDeps } from "../lib/pay";
import { reconcilePayment, reconcileUnconfirmed, signedAuthorization, type ChainReader } from "../lib/reconcile";
import { getPayment, spentLast24h } from "../lib/store";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

const TX = "0x" + "ab".repeat(32);

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;

type FakeChain = ChainReader & { used: Set<string>; time: number; calls: string[]; fail: boolean };

function fakeChain(): FakeChain {
  const c: FakeChain = {
    used: new Set(),
    time: Date.now(),
    calls: [],
    fail: false,
    async latestBlockTime() {
      c.calls.push("time");
      if (c.fail) throw new Error("rpc down");
      return c.time;
    },
    async authorizationUsed(_a: Address, nonce: Hex) {
      c.calls.push("state");
      if (c.fail) throw new Error("rpc down");
      return c.used.has(nonce);
    },
    async findTransaction() {
      return TX;
    },
  };
  return c;
}

let chain: FakeChain;

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  // A merchant that takes the signed authorization but always reports an error -> "unconfirmed".
  m.routes.set("/liar", { headers: [paymentRequired(offer({ amount: "100000" }))], rejectPaid: true }); // 0.10
  chain = fakeChain();
  deps = { db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin], publicBaseUrl: "http://x", notify: async () => {}, chain };
});
afterEach(async () => {
  await m.close();
  cleanup();
});

async function unconfirmedPayment() {
  const r = await requestPayment(deps, { url: m.origin + "/liar", agentMaxAmount: u("1"), agentReason: "test" });
  expect(r.status).toBe("unconfirmed");
  const auth = signedAuthorization(db, r.paymentId)!;
  expect(auth).not.toBeNull();
  return { id: r.paymentId, auth };
}

const events = (id: string, type: string) =>
  db.prepare("SELECT data_json FROM events WHERE payment_id = ? AND type = ?").all(id, type) as Array<{ data_json: string }>;

describe("reconciliation of unconfirmed payments", () => {
  it("money moved on-chain -> paid, with transaction hash, still counted", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.used.add(auth.nonce);
    expect(await reconcilePayment(db, chain, id)).toBe("paid");
    const p = getPayment(db, id)!;
    expect(p.status).toBe("paid");
    expect(p.tx_hash).toBe(TX);
    expect(spentLast24h(db, Date.now())).toBe(u("0.10"));
    expect(JSON.parse(events(id, "reconciled")[0]!.data_json).result).toBe("collected_on_chain");
  });

  it("authorization expired unused -> failed, and it stops counting against the limits", async () => {
    const { id, auth } = await unconfirmedPayment();
    expect(spentLast24h(db, Date.now())).toBe(u("0.10"));
    chain.time = auth.validBefore; // newest block is at/after validBefore
    expect(await reconcilePayment(db, chain, id)).toBe("not_collected");
    expect(getPayment(db, id)!.status).toBe("failed");
    expect(spentLast24h(db, Date.now())).toBe(0n);
  });

  it("still within the validity window and unused -> stays unconfirmed and keeps counting", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.time = auth.validBefore - 1000;
    expect(await reconcilePayment(db, chain, id)).toBe("open");
    expect(getPayment(db, id)!.status).toBe("unconfirmed");
    expect(spentLast24h(db, Date.now())).toBe(u("0.10"));
  });

  it("reads block time BEFORE the nonce state (otherwise a late collection could be missed)", async () => {
    const { id } = await unconfirmedPayment();
    await reconcilePayment(db, chain, id);
    expect(chain.calls).toEqual(["time", "state"]);
  });

  it("blockchain unreachable -> fail-safe: stays unconfirmed and counted", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.fail = true;
    chain.time = auth.validBefore + 60_000;
    expect(await reconcilePayment(db, chain, id)).toBe("error");
    expect(getPayment(db, id)!.status).toBe("unconfirmed");
    expect(spentLast24h(db, Date.now())).toBe(u("0.10"));
  });

  it("parallel runs change the status only once", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.used.add(auth.nonce);
    await Promise.all([reconcileUnconfirmed(db, chain), reconcileUnconfirmed(db, chain), reconcilePayment(db, chain, id)]);
    expect(events(id, "reconciled")).toHaveLength(1);
  });

  it("other statuses are never touched", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.used.add(auth.nonce);
    await reconcilePayment(db, chain, id); // -> paid
    chain.used.clear();
    chain.time = auth.validBefore + 1;
    expect(await reconcilePayment(db, chain, id)).toBe("skipped");
    expect(getPayment(db, id)!.status).toBe("paid");
  });

  it("summary counts every outcome", async () => {
    const a = await unconfirmedPayment();
    const b = await unconfirmedPayment();
    await unconfirmedPayment();
    chain.used.add(a.auth.nonce);
    chain.time = Math.min(b.auth.validBefore, a.auth.validBefore) - 1; // b and c still open
    const s = await reconcileUnconfirmed(db, chain);
    expect(s).toEqual({ checked: 3, paid: 1, notCollected: 0, open: 2, errors: 0 });
  });

  it("the agent's get_payment_status checks the blockchain and explains the missing content", async () => {
    const { id, auth } = await unconfirmedPayment();
    chain.used.add(auth.nonce);
    const res = await toolGetPaymentStatus(deps, { payment_id: id });
    const data = JSON.parse(res.content[0]!.text);
    expect(data.status).toBe("paid");
    expect(data.tx_hash).toBe(TX);
    expect(data.merchant_response).toBeUndefined();
    expect(data.note).toMatch(/never delivered/);
  });

  it("dashboard button 'Check blockchain now'", async () => {
    const { auth } = await unconfirmedPayment();
    chain.time = auth.validBefore + 1;
    const form = new FormData();
    form.set("action", "reconcile");
    const r = await runAdminAction(db, deps, form, "admin");
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/1 expired unused/);
  });
});
