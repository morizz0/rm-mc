/**
 * The real Next.js route handler for the approve/decline buttons.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";

const BASE = "http://192.168.1.50:3000";
let dir: string;
let m: MockMerchant;
let mod: typeof import("../app/approve/[id]/decide/route");
let rt: typeof import("../lib/runtime");
let pay: typeof import("../lib/pay");
const notices: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rm-mc-route-"));
  m = await startMockMerchant();
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, "t.db"),
    AGENT_PRIVATE_KEY: generatePrivateKey(),
    MERCHANT_ADDRESS: offer().payTo as string,
    MERCHANT_DEMO_URL: m.origin,
    PUBLIC_BASE_URL: BASE,
    X402_NETWORK: "eip155:84532",
    NEXT_RUNTIME: "nodejs", // do not load the real .env
  });
  rt = await import("../lib/runtime");
  pay = await import("../lib/pay");
  mod = await import("../app/approve/[id]/decide/route");
  rt.getRuntime().deps.notify = async (n) => void notices.push(n.approvalUrl);
});
afterAll(async () => {
  rt.getRuntime().db.close();
  await m.close();
  rmSync(dir, { recursive: true, force: true });
});

async function newPending() {
  const r = await pay.requestPayment(rt.getRuntime().deps, { url: m.origin + "/report", agentMaxAmount: 1_000_000n, agentReason: "x" });
  const link = new URL(notices.at(-1)!);
  return { id: r.paymentId, token: link.searchParams.get("t")! };
}

function post(id: string, body: Record<string, string>, headers: Record<string, string>) {
  return mod.POST(
    new Request(`${BASE}/approve/${id}/decide`, { method: "POST", body: new URLSearchParams(body), headers }),
    { params: Promise.resolve({ id }) },
  );
}
const SAME = { origin: BASE, host: "192.168.1.50:3000", "sec-fetch-site": "same-origin" };

describe("approve route", () => {
  it("GET can never approve", async () => {
    const res = mod.GET();
    expect(res.status).toBe(405);
  });

  it("a POST from a foreign website is refused (CSRF)", async () => {
    const { id, token } = await newPending();
    const res = await post(id, { t: token, action: "approve" }, { origin: "https://evil.example", host: "192.168.1.50:3000" });
    expect(res.status).toBe(403);
    expect(m.signatures).toHaveLength(0);
  });

  it("a wrong token is refused", async () => {
    const { id } = await newPending();
    const res = await post(id, { t: "wrong-token-wrong-token-wrong", action: "approve" }, SAME);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("?e=1");
    expect(m.signatures).toHaveLength(0);
  });

  it("on a plain-http Wi-Fi address 'Yes, pay' is impossible (no passkeys there) — nothing is paid", async () => {
    const { id, token } = await newPending();
    const res = await post(id, { t: token, action: "approve" }, SAME);
    expect(res.headers.get("location")).toContain("?e=passkey");
    expect(m.signatures).toHaveLength(0);
  });

  it("declining via the link still works without a passkey, exactly once", async () => {
    const { id, token } = await newPending();
    const first = await post(id, { t: token, action: "decline" }, SAME);
    expect(first.headers.get("location")).toBe(`/approve/${id}/done`);
    const second = await post(id, { t: token, action: "decline" }, SAME);
    expect(second.headers.get("location")).toContain("?e=1");
    expect(m.signatures).toHaveLength(0);
  });
});
