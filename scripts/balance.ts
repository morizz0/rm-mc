/**
 * npm run balance
 *
 * Shows the test-USDC (and test-ETH) balance of all wallets on Base Sepolia.
 * Reads only public addresses from .env.
 */
import { formatEther, isAddress, type Address } from "viem";
import { assertTestnetOnly, explorerAddressUrl, loadEnv } from "../lib/config";
import { getEthBalance, getUsdcBalance } from "../lib/chain";
import { formatUsdc } from "../lib/money";

async function main(): Promise<void> {
  loadEnv();
  assertTestnetOnly();

  const wallets: Array<[string, string | undefined]> = [
    ["Agent wallet (pays)", process.env.AGENT_ADDRESS],
    ["Merchant wallet (receives)", process.env.MERCHANT_ADDRESS],
    ["Foreign merchant (not allowed)", process.env.FOREIGN_MERCHANT_ADDRESS],
  ];

  console.log("Balances on Base Sepolia (testnet):\n");
  for (const [label, address] of wallets) {
    if (!address || !isAddress(address)) {
      console.log(`${label}: missing — run \`npm run wallets\` first.`);
      continue;
    }
    const [usdc, eth] = await Promise.all([
      getUsdcBalance(address as Address),
      getEthBalance(address as Address),
    ]);
    console.log(`${label}`);
    console.log(`  ${address}`);
    console.log(`  ${formatUsdc(usdc)}   |   ${formatEther(eth)} ETH (testnet)`);
    console.log(`  ${explorerAddressUrl(address)}\n`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "Unknown error while reading balances.");
  process.exit(1);
});
