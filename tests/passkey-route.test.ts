/**
 * The real approval route handlers with passkey protection switched on.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { softAuthenticator } from "./helpers/soft-authenticator";

const BASE = "https://rmmc.example";
const SAME = { origin: BASE, host: "rmmc.example", "sec-fetch-site": "same-origin" };
let dir: string;
let m: MockMerchant;
let decide: typeof import("../app/approve/[id]/decide/route");
let challenge: typeof import("../app/approve/[id]/passkey/route");
let rt: typeof import("../lib/runtime");
let pay: typeof import("../lib/pay");
let pk: typeof import("../lib/passkey");
const notices: string[] = [];
const device = softAuthenticator();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rm-mc-pk-"));
  m = await startMockMerchant();
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, "t.db"),
    AGENT_PRIVATE_KEY: generatePrivateKey(),
    MERCHANT_ADDRESS: offer().payTo as string,
    MERCHANT_DEMO_URL: m.origin,
    PUBLIC_BASE_URL: BASE,
    X402_NETWORK: "eip155:84532",
    NEXT_RUNTIME: "nodejs",
  });
  rt = await import("../lib/runtime");
  pay = await import("../lib/pay");
  pk = await import("../lib/passkey");
  decide = await import("../app/approve/[id]/decide/route");
  challenge = await import("../app/approve/[id]/passkey/route");
  rt.getRuntime().deps.notify = async (n) => void notices.push(n.approvalUrl);
  // the owner registers a passkey in the dashboard
  const { db } = rt.getRuntime();
  const ctx = pk.passkeyContext(BASE);
  const options = await pk.registrationOptions(db, ctx);
  expect((await pk.registerPasskey(db, ctx, device.register(options, BASE) as never, "Phone", "admin")).ok).toBe(true);
});
afterAll(async () => {
  rt.getRuntime().db.close();
  await m.close();
  rmSync(dir, { recursive: true, force: true });
});

async function newPending() {
  const r = await pay.requestPayment(rt.getRuntime().deps, { url: m.origin + "/report", agentMaxAmount: 1_000_000n, agentReason: "x" });
  return { id: r.paymentId, token: new URL(notices.at(-1)!).searchParams.get("t")! };
}

function postDecide(id: string, body: Record<string, string>) {
  return decide.POST(
    new Request(`${BASE}/approve/${id}/decide`, { method: "POST", body: new URLSearchParams(body), headers: SAME }),
    { params: Promise.resolve({ id }) },
  );
}

async function getChallenge(id: string, token: string) {
  const res = await challenge.POST(
    new Request(`${BASE}/approve/${id}/passkey`, { method: "POST", body: JSON.stringify({ t: token }), headers: { ...SAME, "content-type": "application/json" } }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: (await res.json()) as { options?: { challenge: string }; error?: string } };
}

const status = (id: string) => (rt.getRuntime().db.prepare("SELECT status FROM payments WHERE id = ?").get(id) as { status: string }).status;

describe("approval link with passkey protection", () => {
  // Note: at most 5 approval requests per hour (flood protection), so tests reuse pending payments.
  let stillPending: { id: string; token: string };

  it("the link alone can no longer approve — nothing is paid", async () => {
    const { id, token } = (stillPending = await newPending());
    const res = await postDecide(id, { t: token, action: "approve" });
    expect(res.headers.get("location")).toContain("?e=passkey");
    expect(status(id)).toBe("pending_approval");
    expect(m.signatures).toHaveLength(0);
  });

  it("without the link token there is no passkey challenge", async () => {
    const r = await getChallenge(stillPending.id, "wrong-token-wrong-token-wrong");
    expect(r.status).toBe(400);
    expect(r.body.options).toBeUndefined();
  });

  it("link + passkey approves and pays exactly once", async () => {
    const { id, token } = await newPending();
    const { body } = await getChallenge(id, token);
    const resp = device.authenticate(body.options!, BASE);
    const res = await postDecide(id, { t: token, action: "approve", passkey: JSON.stringify(resp) });
    expect(res.headers.get("location")).toBe(`/approve/${id}/done`);
    expect(status(id)).toBe("paid");
    expect(m.signatures).toHaveLength(1);
    const again = await postDecide(id, { t: token, action: "approve", passkey: JSON.stringify(resp) });
    expect(again.headers.get("location")).toContain("?e=");
    expect(m.signatures).toHaveLength(1);
  });

  it("a passkey confirmation for another payment does not work", async () => {
    const a = await newPending();
    const b = await newPending();
    const { body } = await getChallenge(a.id, a.token);
    const resp = device.authenticate(body.options!, BASE);
    const res = await postDecide(b.id, { t: b.token, action: "approve", passkey: JSON.stringify(resp) });
    expect(res.headers.get("location")).toContain("?e=passkey");
    expect(status(b.id)).toBe("pending_approval");
  });

  it("declining never needs the passkey", async () => {
    const { id, token } = stillPending;
    const res = await postDecide(id, { t: token, action: "decline" });
    expect(res.headers.get("location")).toBe(`/approve/${id}/done`);
    expect(status(id)).toBe("declined");
  });
});
