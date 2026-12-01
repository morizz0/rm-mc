/**
 * npm run secrets
 *
 * Adds missing settings to .env (never overwrites existing ones, never prints secret values):
 *  - NTFY_TOPIC        long random push topic (anyone who knows it could read your pushes)
 *  - PUBLIC_BASE_URL   where your phone reaches this computer (same Wi-Fi: LAN IP)
 *  - ADMIN_PASSWORD    dashboard password
 *  - MCP_PATH_SECRET   secret part of the MCP endpoint URL
 *  - SESSION_SECRET    signs dashboard session cookies
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";

const ENV_PATH = ".env";

/** Best guess for the Wi-Fi address: prefer typical home-router ranges (192.168.x), skip VPN adapters. */
function lanIp(): string | null {
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) candidates.push({ name, address: ni.address });
    }
  }
  const notVpn = candidates.filter((c) => !/warp|vpn|tailscale|zerotier|vethernet|virtual|wsl/i.test(c.name));
  for (const re of [/^192\.168\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./]) {
    const hit = notVpn.find((c) => re.test(c.address));
    if (hit) return hit.address;
  }
  return null;
}

const rnd = (bytes: number) => randomBytes(bytes).toString("base64url");

const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
const has = (key: string) => new RegExp(`^${key}=.+`, "m").test(existing);

const ip = lanIp();
const wanted: Array<[string, string, string]> = [
  ["NTFY_TOPIC", `rmmc-${rnd(24)}`, "secret push topic"],
  ["PUBLIC_BASE_URL", ip ? `http://${ip}:3000` : "http://localhost:3000", "address your phone uses"],
  ["ADMIN_PASSWORD", rnd(18), "dashboard password"],
  ["MCP_PATH_SECRET", rnd(24), "secret MCP path"],
  ["SESSION_SECRET", rnd(32), "cookie signing key"],
];

const lines: string[] = [];
for (const [key, value, label] of wanted) {
  if (has(key)) {
    console.log(`  kept     ${key} (${label})`);
    continue;
  }
  lines.push(`${key}=${value}`);
  console.log(`  added    ${key} (${label})`);
}

if (lines.length) {
  const prefix = existing && !existing.endsWith("\n") ? existing + "\n" : existing;
  writeFileSync(ENV_PATH, prefix + "# --- added by `npm run secrets` ---\n" + lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
}
console.log("\nDone. Secret values are in .env only. To see what you need on your phone: npm run phone-setup");
