/**
 * npm run rotate-secrets
 *
 * Replaces the dashboard password, the secret MCP path and the ntfy push topic with new random
 * values — written ONLY to .env, never printed. Also logs out every dashboard session.
 * Wallet keys stay unchanged (testnet keys).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { openDb } from "../lib/db";
import { describeValue, newSecretValue, replaceEnvValues, ROTATED_KEYS } from "../lib/env-file";

const ENV_PATH = ".env";

if (!existsSync(ENV_PATH)) {
  console.error("No .env found. Run `npm run wallets` and `npm run secrets` first.");
  process.exit(1);
}

const before = readFileSync(ENV_PATH, "utf8");
const values = Object.fromEntries(ROTATED_KEYS.map((k) => [k, newSecretValue(k)]));
const { text } = replaceEnvValues(before, values);
writeFileSync(ENV_PATH, text, { encoding: "utf8", mode: 0o600 });

// Old dashboard sessions must not survive a password change.
let loggedOut = 0;
try {
  const db = openDb(process.env.DATABASE_PATH || "data/rm-mc.db");
  loggedOut = db.prepare("DELETE FROM sessions").run().changes;
  db.close();
} catch {
  /* no database yet */
}

console.log("New secrets written to .env (values are not shown here):");
for (const k of ROTATED_KEYS) console.log(`  ${k.padEnd(16)} ${describeValue(text, k)}`);
console.log(`  Dashboard sessions logged out: ${loggedOut}`);
console.log(`
What to do now:
  1. Restart rm/mc (stop it with Ctrl+C, then start it again) so it uses the new values.
  2. Dashboard: log in again. The new password is the line ADMIN_PASSWORD=... in .env.
  3. Phone: in the ntfy app, unsubscribe the old topic and subscribe to the new one.
     Show it with: npm run phone-setup
  4. AI connections (Claude Code, Claude.ai, ChatGPT) use the old MCP address and stop working.
     Add them again with the new address (MCP_PATH_SECRET in .env).`);
