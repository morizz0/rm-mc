/**
 * Agent access tokens (A3) and per-agent budgets (A5).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import {
  agentForToken, agentOverview, createAgentToken, pathOnlyAllowed, revokeAgentToken, setAgentLimit, setPathOnlyAllowed,
} from "../lib/agents";
import type { DB } from "../lib/db";
import { createEndpoint } from "../lib/mcp-endpoint";
import { parseUsdc as u } from "../lib/money";
import { payApproved, requestPayment, type PayDeps } from "../lib/pay";
import { evaluate, DEFAULT_RULES } from "../lib/policy";
import { COUNTED_CONDITION, decideApproval, getPayment } from "../lib/store";
import nextConfig from "../next.config";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

const SECRET = "test-secret-test-secret-test-secret";
const ENV = { MCP_PATH_SECRET: SECRET, PUBLIC_BASE_URL: "https://demo.example.com" } as unknown as NodeJS.ProcessEnv;

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;
let links: string[];

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  links = [];
  m.routes.set("/quote", { headers: [paymentRequired(offer({ amount: "10000" }))] }); // 0.01
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] }); // 0.50
  deps = {
    db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin], publicBaseUrl: "https://demo.example.com",
    notify: async (n) => void links.push(n.approvalUrl),
  };
});
afterEach(async () => {
  await m.close();
  cleanup();
});

let nextId = 1;
async function rpc(serve: ReturnType<typeof createEndpoint>, method: string, params: unknown, auth?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", host: "demo.example.com" };
  if (auth !== undefined) headers.authorization = auth;
  const res = await serve(
    new Request(`https://demo.example.com/mcp/${SECRET}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) }),
    SECRET,
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const toolData = (r: { body: { result?: { content?: Array<{ text: string }> } } }) => JSON.parse(r.body.result!.content![0]!.text);

describe("agent tokens", () => {
  it("only the hash is stored; the plain token works exactly while not revoked", () => {
    const { agent, token } = createAgentToken(db, "Claude", null, "admin");
    expect(token).toMatch(/^rmmc_[A-Za-z0-9_-]{43}$/);
    const dump = JSON.stringify(db.prepare("SELECT * FROM agent_tokens").all(), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(dump).not.toContain(token);
    expect(agentForToken(db, token)?.name).toBe("Claude");
    expect(agentForToken(db, token + "x")).toBeNull();
    expect(revokeAgentToken(db, agent.id, "admin")).toBe(true);
    expect(agentForToken(db, token)).toBeNull();
    const logged = db.prepare("SELECT what FROM rule_changes WHERE what LIKE 'agent_token_%' ORDER BY seq").all();
    expect(logged).toEqual([{ what: "agent_token_create" }, { what: "agent_token_revoke" }]);
  });

  it("MCP endpoint: valid token works, wrong/revoked token is refused with 401", async () => {
    const serve = createEndpoint(() => deps, ENV);
    const { agent, token } = createAgentToken(db, "Claude", null, "admin");
    expect((await rpc(serve, "tools/list", {}, `Bearer ${token}`)).status).toBe(200);
    expect((await rpc(serve, "tools/list", {}, "Bearer rmmc_wrong")).status).toBe(401);
    expect((await rpc(serve, "tools/list", {}, "Basic abc")).status).toBe(401);
    revokeAgentToken(db, agent.id, "admin");
    expect((await rpc(serve, "tools/list", {}, `Bearer ${token}`)).status).toBe(401);
  });

  it("without a token: allowed only while the owner allows 'secret path only'", async () => {
    const serve = createEndpoint(() => deps, ENV);
    expect(pathOnlyAllowed(db)).toBe(true);
    expect((await rpc(serve, "tools/list", {})).status).toBe(200);
    setPathOnlyAllowed(db, false, "admin");
    const r = await rpc(serve, "tools/list", {});
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/access token is required/);
  });

  it("the log shows which agent asked, and an agent only sees its own payments", async () => {
    const serve = createEndpoint(() => deps, ENV);
    const claude = createAgentToken(db, "Claude", null, "admin").token;
    const gpt = createAgentToken(db, "ChatGPT", null, "admin").token;
    const paid = toolData(await rpc(serve, "tools/call", { name: "request_payment", arguments: { url: m.origin + "/quote", max_amount_usdc: "0.05", reason: "a" } }, `Bearer ${claude}`));
    expect(paid.status).toBe("paid");
    expect(getPayment(db, paid.payment_id)!.agent_name).toBe("Claude");

    const other = await rpc(serve, "tools/call", { name: "get_payment_status", arguments: { payment_id: paid.payment_id } }, `Bearer ${gpt}`);
    expect(other.body.result.isError).toBe(true);
    const list = toolData(await rpc(serve, "tools/call", { name: "list_spending", arguments: {} }, `Bearer ${gpt}`));
    expect(list.payments).toEqual([]);
    const own = toolData(await rpc(serve, "tools/call", { name: "list_spending", arguments: {} }, `Bearer ${claude}`));
    expect(own.payments).toHaveLength(1);
  });

  it("no MCP tool can create, change or revoke tokens", async () => {
    const serve = createEndpoint(() => deps, ENV);
    const tools = (await rpc(serve, "tools/list", {})).body.result.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name).filter((n) => /token|agent|auth|key/i.test(n))).toEqual([]);
  });
});

describe("budget per agent (A5)", () => {
  it("policy: the agent's own limit applies in addition to the global limits", () => {
    const ctx = { rules: DEFAULT_RULES, allowlist: new Set([String(offer().payTo).toLowerCase()]), spentLast24h: 0n, spentToRecipientLast24h: 0n };
    const req = { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: u("0.05"), recipient: String(offer().payTo), agentMaxAmount: u("1") };
    expect(evaluate(req, { ...ctx, agent: { name: "A", dailyLimit: u("0.10"), spentLast24h: u("0.06") } }).rule).toBe("agent_daily_limit");
    expect(evaluate(req, { ...ctx, agent: { name: "A", dailyLimit: u("0.10"), spentLast24h: u("0.05") } }).decision).toBe("ALLOWED_AUTONOMOUS");
    expect(evaluate(req, { ...ctx, agent: { name: "A", dailyLimit: null, spentLast24h: u("100") } }).decision).toBe("ALLOWED_AUTONOMOUS");
    // global limit still wins even with a generous agent limit
    expect(evaluate(req, { ...ctx, spentLast24h: u("4.99"), agent: { name: "A", dailyLimit: u("100"), spentLast24h: 0n } }).rule).toBe("daily_limit");
  });

  it("end to end: one agent hits its own limit, another agent can still pay", async () => {
    const a = createAgentToken(db, "Small", u("0.02"), "admin").agent;
    const b = createAgentToken(db, "Other", null, "admin").agent;
    const asA = { ...deps, agent: a };
    expect((await requestPayment(asA, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "1" })).status).toBe("paid");
    expect((await requestPayment(asA, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "2" })).status).toBe("paid");
    const third = await requestPayment(asA, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "3" });
    expect(third.status).toBe("rejected");
    expect(third.ruleReason).toMatch(/agent "Small"/);
    expect((await requestPayment({ ...deps, agent: b }, { url: m.origin + "/quote", agentMaxAmount: u("1"), agentReason: "x" })).status).toBe("paid");

    const overview = agentOverview(db, COUNTED_CONDITION);
    expect(overview.map((o) => [o.name, o.spent24h])).toEqual([["Small", u("0.02")], ["Other", u("0.01")]]);
  });

  it("lowering an agent's limit or revoking it also stops an already-approved payment", async () => {
    const a = createAgentToken(db, "Claude", null, "admin").agent;
    const r = await requestPayment({ ...deps, agent: a }, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    expect(r.status).toBe("pending_approval");
    decideApproval(db, r.paymentId, new URL(links[0]!).searchParams.get("t"), "approve");
    revokeAgentToken(db, a.id, "admin");
    const paid = await payApproved({ ...deps, agent: a }, r.paymentId);
    expect(paid.status).toBe("rejected");
    expect(paid.ruleReason).toMatch(/revoked/);
    expect(m.signatures).toHaveLength(0);
    expect(setAgentLimit(db, a.id, u("1"), "admin")).toBe(false); // revoked agents cannot be changed
  });
});

describe("terminal log masking", () => {
  it("Next.js does not log request paths that contain the MCP secret or approval tokens", () => {
    const logging = nextConfig.logging as { incomingRequests: { ignore: RegExp[] } };
    const hidden = (path: string) => logging.incomingRequests.ignore.some((re) => re.test(path));
    expect(hidden(`/mcp/${SECRET}`)).toBe(true);
    expect(hidden("/approve/pay_x?t=secret-token")).toBe(true);
    expect(hidden("/dashboard")).toBe(false);
  });
});
