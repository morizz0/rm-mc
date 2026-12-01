/**
 * npm run reconcile — checks every "unconfirmed" payment against the blockchain once (read-only).
 * The web app does the same automatically every minute.
 */
import { reconcileUnconfirmed, summaryText, viemChainReader } from "../lib/reconcile";
import { getRuntime } from "../lib/runtime";

async function main() {
  const { db } = getRuntime();
  const summary = await reconcileUnconfirmed(db, viemChainReader());
  console.log(summaryText(summary));
  process.exit(summary.errors ? 1 : 0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Reconciliation failed.");
  process.exit(1);
});
