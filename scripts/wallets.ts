/**
 * npm run wallets
 *
 * Creates fresh TESTNET wallets and writes their private keys ONLY to .env.
 * Prints public addresses only — never private keys.
 * Refuses to overwrite existing wallets (they may already hold test USDC).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ALLOWED_NETWORK, explorerAddressUrl } from "../lib/config";

const ENV_PATH = ".env";

function ensureEnvIsGitIgnored(): void {
  try {
    execFileSync("git", ["check-ignore", "-q", ENV_PATH], { stdio: "ignore" });
  } catch {
    console.error("ABORTED: .env is not listed in .gitignore. Fix .gitignore first so keys can never be committed.");
    process.exit(1);
  }
}

function main(): void {
  ensureEnvIsGitIgnored();

  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  if (/^AGENT_PRIVATE_KEY=/m.test(existing)) {
    console.error("ABORTED: .env already contains wallets. Not overwriting them (they may hold test USDC).");
    console.error("Run `npm run balance` to see the existing addresses.");
    process.exit(1);
  }

  const agentKey = generatePrivateKey();
  const merchantKey = generatePrivateKey();
  // The foreign merchant only needs an address; its key is thrown away on purpose.
  const foreignAddress = privateKeyToAccount(generatePrivateKey()).address;

  const agent = privateKeyToAccount(agentKey).address;
  const merchant = privateKeyToAccount(merchantKey).address;

  const block = [
    "# --- Test wallets (created by `npm run wallets`) — TESTNET ONLY, never share ---",
    `X402_NETWORK=${ALLOWED_NETWORK}`,
    `AGENT_PRIVATE_KEY=${agentKey}`,
    `AGENT_ADDRESS=${agent}`,
    `MERCHANT_PRIVATE_KEY=${merchantKey}`,
    `MERCHANT_ADDRESS=${merchant}`,
    `FOREIGN_MERCHANT_ADDRESS=${foreignAddress}`,
    "",
  ].join("\n");

  const prefix = existing && !existing.endsWith("\n") ? existing + "\n" : existing;
  writeFileSync(ENV_PATH, prefix + block, { encoding: "utf8", mode: 0o600 });

  console.log("Created test wallets (Base Sepolia). Private keys were written to .env only.\n");
  console.log(`Agent wallet (pays):              ${agent}`);
  console.log(`  ${explorerAddressUrl(agent)}`);
  console.log(`Merchant wallet (receives):       ${merchant}`);
  console.log(`  ${explorerAddressUrl(merchant)}`);
  console.log(`Foreign merchant (not allowed):   ${foreignAddress}`);
  console.log(`  ${explorerAddressUrl(foreignAddress)}`);
  console.log("\nNext: send 20 test USDC on Base Sepolia to the AGENT wallet via https://faucet.circle.com");
}

main();
