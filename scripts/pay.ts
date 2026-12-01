/**
 * npm run pay -- <url> <max_usdc> [reason]
 *
 * Command-line test of the full rm/mc payment flow (rules, approval, single signing path).
 * Example: npm run pay -- http://localhost:4021/quote 0.05 "test"
 */
import { explorerTxUrl } from "../lib/config";
import { formatUsdc, parseUsdc } from "../lib/money";
import { requestPayment } from "../lib/pay";
import { getRuntime } from "../lib/runtime";

async function main(): Promise<void> {
  const [url, max, ...reason] = process.argv.slice(2);
  if (!url || !max) {
    console.error('Usage: npm run pay -- <url> <max_usdc> [reason]   e.g. npm run pay -- http://localhost:4021/quote 0.05 "test"');
    process.exit(1);
  }
  const { deps } = getRuntime();
  const r = await requestPayment(deps, { url, agentMaxAmount: parseUsdc(max), agentReason: reason.join(" ") || "command-line test" });
  console.log(`Payment ID: ${r.paymentId}`);
  console.log(`Status:     ${r.status}`);
  if (r.amount !== null) console.log(`Amount:     ${formatUsdc(r.amount)}`);
  if (r.recipient) console.log(`Recipient:  ${r.recipient}`);
  console.log(`Rule:       ${r.ruleReason}`);
  if (r.txHash) console.log(`Tx:         ${explorerTxUrl(r.txHash)}`);
  if (r.merchantResponse) console.log(`Merchant data (untrusted): ${r.merchantResponse}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "Unknown error");
  process.exit(1);
});
