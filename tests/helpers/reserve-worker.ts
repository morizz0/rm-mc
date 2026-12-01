/**
 * Child process for the concurrency test: waits for a shared start time, then fires
 * reservations as fast as possible against the same database file.
 * Prints the number of authorized reservations.
 */
import { ALLOWED_NETWORK, USDC_ADDRESS } from "../../lib/config";
import { openDb } from "../../lib/db";
import { evaluateAndReserve } from "../../lib/store";

const [dbPath, startAtRaw, countRaw, ...recipients] = process.argv.slice(2);
const db = openDb(dbPath!);
const startAt = Number(startAtRaw);
const count = Number(countRaw);

while (Date.now() < startAt) {
  /* spin until all workers start together */
}

let authorized = 0;
for (let i = 0; i < count; i++) {
  const r = evaluateAndReserve(db, {
    network: ALLOWED_NETWORK, asset: USDC_ADDRESS, amount: 100_000n, recipient: recipients[i % recipients.length]!,
    agentMaxAmount: 1_000_000n, url: "http://localhost:4021/quote", agentReason: "race", requirement: {},
  });
  if (r.status === "authorized") authorized++;
}
db.close();
process.stdout.write(String(authorized));
