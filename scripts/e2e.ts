/**
 * npm run e2e  [-- --skip-approval] [-- --base http://localhost:3000]
 *
 * Real end-to-end run on Base Sepolia, through the running app exactly like an AI agent and the owner would:
 *   1. /quote     0.01  -> paid autonomously (via MCP)
 *   2. /expensive 3.00  -> rejected (maximum per payment)
 *   3. /foreign   0.02  -> approval pending (not on allowlist) — you can tap "No" on your phone
 *   4. /report    0.50  -> approval pending -> YOU tap "Yes, pay" on your phone -> paid
 *   5. emergency stop via the dashboard -> /quote rejected -> resume
 * Needs: `npm run merchant` and `npm run dev` running, test USDC on the agent wallet.
 */
import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";
import { loadEnv } from "../lib/config";

loadEnv();
const args = process.argv.slice(2);
const base = (args.includes("--base") ? args[args.indexOf("--base") + 1]! : "http://localhost:3000").replace(/\/+$/, "");
const skipApproval = args.includes("--skip-approval");
const merchant = process.env.MERCHANT_DEMO_URL || "http://localhost:4021";
const secret = process.env.MCP_PATH_SECRET;
const password = process.env.ADMIN_PASSWORD;
if (!secret || !password) throw new Error("Run `npm run secrets` first.");

let rpcId = 1;
async function tool(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp/${secret}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const json = JSON.parse(raw.trim().startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join(""));
  return JSON.parse(json.result.content[0].text);
}

const origin = new URL(base).origin;
let cookie = "";
async function dashboard(path: string, form: Record<string, string>) {
  const res = await fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { origin, "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(form),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return res.headers.get("location") ?? "";
}

const results: Array<[string, string, string, boolean]> = [];
function check(step: string, expected: string, actual: string) {
  const ok = expected === actual;
  results.push([step, expected, actual, ok]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}: expected ${expected}, got ${actual}`);
}

const chain = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined) });
async function onChain(tx: string) {
  const r = await chain.waitForTransactionReceipt({ hash: tx as `0x${string}`, timeout: 60_000 });
  return r.status;
}

console.log(`rm/mc end-to-end test against ${base} (merchant ${merchant})\n`);
const before = await tool("get_balance", {});
console.log(`Agent wallet: ${before.usdc_balance}, remaining 24h budget: ${before.remaining_daily_budget}\n`);

// 1
const quote = await tool("request_payment", { url: `${merchant}/quote`, max_amount_usdc: "0.05", reason: "E2E: quote" });
check("1 /quote 0.01 autonomous", "paid", quote.status);
if (quote.tx_hash) {
  check("1 transaction confirmed on-chain", "success", await onChain(quote.tx_hash));
  console.log(`      ${quote.explorer_url}`);
}

// 2
const expensive = await tool("request_payment", { url: `${merchant}/expensive`, max_amount_usdc: "5", reason: "E2E: expensive" });
check("2 /expensive 3.00 above maximum", "rejected", expensive.status);

// 3
const foreign = await tool("request_payment", { url: `${merchant}/foreign`, max_amount_usdc: "0.05", reason: "E2E: foreign merchant (please tap No)" });
check("3 /foreign unknown recipient", "approval_pending", foreign.status);

// 4
const report = await tool("request_payment", { url: `${merchant}/report`, max_amount_usdc: "1", reason: "E2E: report (please tap Yes, pay)" });
check("4 /report 0.50 needs approval", "approval_pending", report.status);
if (!skipApproval && report.status === "approval_pending") {
  console.log("\n>>> Check your phone: open the push for the 0.50 USDC report and tap \"Yes, pay\". Waiting up to 10 minutes…\n");
  const until = Date.now() + 10.5 * 60_000;
  let s = report;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 5000));
    s = await tool("get_payment_status", { payment_id: report.payment_id });
    if (s.status !== "approval_pending" && s.status !== "in_progress") break;
  }
  check("4 /report after your approval", "paid", s.status);
  if (s.tx_hash) {
    check("4 transaction confirmed on-chain", "success", await onChain(s.tx_hash));
    console.log(`      ${s.explorer_url}`);
  }
}

// 5
const login = await dashboard("/dashboard/session", { action: "login", password });
check("5 dashboard login", "/dashboard", login);
const stop = await dashboard("/dashboard/actions", { action: "emergency_stop" });
check("5 emergency stop", "ok=1", stop.includes("ok=1") ? "ok=1" : stop);
const stopped = await tool("request_payment", { url: `${merchant}/quote`, max_amount_usdc: "0.05", reason: "E2E: during emergency stop" });
check("5 /quote during emergency stop", "rejected", stopped.status);
const resume = await dashboard("/dashboard/actions", { action: "resume" });
check("5 resume", "ok=1", resume.includes("ok=1") ? "ok=1" : resume);
await dashboard("/dashboard/session", { action: "logout" });

const after = await tool("get_balance", {});
console.log(`\nAgent wallet now: ${after.usdc_balance}`);
const failed = results.filter((r) => !r[3]);
console.log(failed.length === 0 ? `\nALL ${results.length} CHECKS PASSED` : `\n${failed.length} of ${results.length} CHECKS FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
