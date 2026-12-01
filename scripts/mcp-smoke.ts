/**
 * npm run mcp-smoke -- [base_url]
 *
 * Talks to the running rm/mc MCP endpoint like an AI client would (Streamable HTTP, JSON-RPC):
 * lists the tools and asks for the 0.01 USDC /quote. Never prints the secret path.
 */
import { loadEnv } from "../lib/config";

loadEnv();
const base = (process.argv[2] || "http://localhost:3000").replace(/\/+$/, "");
const secret = process.env.MCP_PATH_SECRET;
if (!secret) {
  console.error("MCP_PATH_SECRET missing — run `npm run secrets`.");
  process.exit(1);
}
const endpoint = `${base}/mcp/${secret}`;
let id = 1;

async function rpc(method: string, params: unknown) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
  });
  const raw = await res.text();
  const json = raw.trim().startsWith("{") ? raw : raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(json);
}

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rm-mc-smoke", version: "1" } });
console.log(`Server: ${init.result.serverInfo.name} ${init.result.serverInfo.version}, protocol ${init.result.protocolVersion}`);
const list = await rpc("tools/list", {});
console.log("Tools:", list.result.tools.map((t: { name: string }) => t.name).join(", "));
const merchant = process.env.MERCHANT_DEMO_URL || "http://localhost:4021";
const call = await rpc("tools/call", {
  name: "request_payment",
  arguments: { url: `${merchant}/quote`, max_amount_usdc: "0.05", reason: "MCP smoke test: fetch a quote" },
});
console.log("request_payment ->", call.result.content[0].text);
