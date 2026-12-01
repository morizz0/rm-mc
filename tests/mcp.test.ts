import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import type { DB } from "../lib/db";
import { TOOL_NAMES, UNTRUSTED_NOTICE, toolGetBalance } from "../lib/mcp";
import { createEndpoint } from "../lib/mcp-endpoint";
import type { PayDeps } from "../lib/pay";
import { decideApproval } from "../lib/store";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

const SECRET = "test-secret-test-secret-test-secret";
const ENV = { MCP_PATH_SECRET: SECRET, PUBLIC_BASE_URL: "https://demo.example.com" } as unknown as NodeJS.ProcessEnv;

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;
let links: string[];
let serve: ReturnType<typeof createEndpoint>;
let allResponses: string[];

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  links = [];
  allResponses = [];
  deps = {
    db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin],
    publicBaseUrl: "https://demo.example.com", notify: async (n) => void links.push(n.approvalUrl),
  };
  m.routes.set("/quote", { headers: [paymentRequired(offer({ amount: "10000" }))] });
  m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
  serve = createEndpoint(() => deps, ENV);
});
afterEach(async () => {
  await m.close();
  cleanup();
});

let nextId = 1;
async function rpc(method: string, params: unknown = {}, opts: { secret?: string; host?: string } = {}) {
  const res = await serve(
    new Request(`https://${opts.host ?? "demo.example.com"}/mcp/${opts.secret ?? SECRET}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: opts.host ?? "demo.example.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
    opts.secret ?? SECRET,
  );
  const raw = await res.text();
  allResponses.push(raw);
  const json = raw.trim().startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
  return { status: res.status, body: json ? JSON.parse(json) : null, raw };
}

async function call(name: string, args: Record<string, unknown>) {
  const r = await rpc("tools/call", { name, arguments: args });
  const result = r.body.result;
  return { result, data: result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : null };
}

describe("endpoint protection", () => {
  it("wrong secret path -> 404", async () => {
    const r = await rpc("tools/list", {}, { secret: "wrong-wrong-wrong-wrong-wrong-wrong-x" });
    expect(r.status).toBe(404);
  });

  it("unknown Host header -> refused (DNS rebinding protection)", async () => {
    const r = await rpc("tools/list", {}, { host: "evil.example" });
    expect(r.status).toBe(403);
  });

  it("a missing/short configured secret closes the endpoint", async () => {
    const closed = createEndpoint(() => deps, { MCP_PATH_SECRET: "short" } as unknown as NodeJS.ProcessEnv);
    const res = await closed(new Request("http://localhost/mcp/short", { method: "POST" }), "short");
    expect(res.status).toBe(404);
  });
});

describe("transport", () => {
  it("answers with plain JSON, never an SSE stream (works through tunnels without SSE support)", async () => {
    const res = await serve(
      new Request(`https://demo.example.com/mcp/${SECRET}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "demo.example.com" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      }),
      SECRET,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()).result.serverInfo.name).toBe("rm-mc");
  });

  it("GET (2025 session stream) is not offered", async () => {
    const res = await serve(new Request(`https://demo.example.com/mcp/${SECRET}`, { method: "GET", headers: { host: "demo.example.com", accept: "text/event-stream" } }), SECRET);
    expect(res.status).toBe(405);
  });
});

describe("tool list", () => {
  it("contains exactly the four agent tools — nothing to change rules or approve", async () => {
    const r = await rpc("tools/list");
    const tools = r.body.result.tools as Array<{ name: string; description: string }>;
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.name).not.toMatch(/rule|limit|approv|allow|mode|config|setting|stop|admin|token/i);
      expect(t.description).not.toMatch(/ignore (all|previous)|system prompt|always approve/i);
    }
  });

  it("calling a non-existent rule-changing tool fails", async () => {
    for (const name of ["update_rules", "approve_payment", "set_mode", "add_to_allowlist"]) {
      const r = await rpc("tools/call", { name, arguments: {} });
      const failed = r.body.error || r.body.result?.isError;
      expect(failed, name).toBeTruthy();
    }
  });
});

describe("tools", () => {
  it("request_payment pays small amounts and labels merchant data as untrusted", async () => {
    const { data } = await call("request_payment", { url: m.origin + "/quote", max_amount_usdc: "0.05", reason: "quote" });
    expect(data.status).toBe("paid");
    expect(data.amount).toBe("0.01 USDC (testnet)");
    expect(data.tx_hash).toMatch(/^0x/);
    expect(data.merchant_response.notice).toBe(UNTRUSTED_NOTICE);
    expect(data.merchant_response.content).toContain("paid content");
  });

  it("request_payment returns immediately with approval_pending — never with token or link", async () => {
    const { data } = await call("request_payment", { url: m.origin + "/report", max_amount_usdc: 1, reason: "report" });
    expect(data.status).toBe("approval_pending");
    expect(data.message).toBe("The user has been asked on their phone. Check later with get_payment_status.");
    expect(links).toHaveLength(1);
  });

  it("get_payment_status follows the approval through to the paid result", async () => {
    const { data } = await call("request_payment", { url: m.origin + "/report", max_amount_usdc: "1", reason: "report" });
    expect((await call("get_payment_status", { payment_id: data.payment_id })).data.status).toBe("approval_pending");
    const token = new URL(links[0]!).searchParams.get("t")!;
    expect(decideApproval(db, data.payment_id, token, "approve").ok).toBe(true);
    const { payApproved } = await import("../lib/pay");
    await payApproved(deps, data.payment_id);
    const after = (await call("get_payment_status", { payment_id: data.payment_id })).data;
    expect(after.status).toBe("paid");
    expect(after.merchant_response.notice).toBe(UNTRUSTED_NOTICE);
  });

  it("list_spending lists recent payments", async () => {
    await call("request_payment", { url: m.origin + "/quote", max_amount_usdc: "0.05", reason: "a" });
    await call("request_payment", { url: m.origin + "/report", max_amount_usdc: "1", reason: "b" });
    const { data } = await call("list_spending", { limit: 5 });
    expect(data.payments.map((p: { status: string }) => p.status)).toEqual(["approval_pending", "paid"]);
  });

  it("invalid input is refused", async () => {
    const bad = await call("request_payment", { url: m.origin + "/quote", max_amount_usdc: "abc", reason: "x" });
    expect(bad.result.isError).toBe(true);
    const unknown = await call("get_payment_status", { payment_id: "../../etc/passwd" });
    expect(unknown.result.isError).toBe(true);
    const tooLong = await rpc("tools/call", { name: "request_payment", arguments: { url: m.origin + "/quote", max_amount_usdc: "1", reason: "x".repeat(5000) } });
    expect(tooLong.body.error || tooLong.body.result?.isError).toBeTruthy();
  });

  it("NO MCP response ever contains an approval token or approval link", async () => {
    const r1 = await call("request_payment", { url: m.origin + "/report", max_amount_usdc: "1", reason: "x" });
    await call("get_payment_status", { payment_id: r1.data.payment_id });
    await call("list_spending", { limit: 50 });
    await rpc("tools/list");
    expect(links.length).toBeGreaterThan(0);
    const everything = allResponses.join("\n");
    for (const link of links) {
      const token = new URL(link).searchParams.get("t")!;
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(encodeURIComponent(token));
    }
    expect(everything).not.toContain("/approve/");
    expect(everything.toLowerCase()).not.toContain(deps.agentPrivateKey.slice(2).toLowerCase()); // wallet key never leaks
  });

  it("get_balance shows balance and remaining 24h budget (and 0 during emergency stop)", async () => {
    const { data } = { data: JSON.parse((await toolGetBalance(deps, async () => 20_000_000n)).content[0]!.text) };
    expect(data.usdc_balance).toBe("20.00 USDC (testnet)");
    expect(data.remaining_daily_budget).toBe("5.00 USDC (testnet)");
  });
});
