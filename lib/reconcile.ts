/**
 * Automatic on-chain reconciliation of "unconfirmed" payments. READ-ONLY: never signs anything.
 *
 * Background: a payment is "unconfirmed" when its signed EIP-3009 authorization was handed to the
 * merchant, but the merchant did not confirm settlement. The money may or may not move. The
 * blockchain is the source of truth:
 *
 *  - USDC's authorizationState(from, nonce) is true  -> the authorization was used: money moved -> "paid"
 *  - still false AND the newest block is past validBefore -> it can never be used any more:
 *    nothing was paid -> "failed" (no longer counts against the limits)
 *  - otherwise -> still open, check again later
 *
 * Order matters: the block time is read FIRST, the nonce state SECOND. If the nonce is unused in a
 * block that is already past validBefore, no later block can use it (block times only increase).
 */
import { parseAbi, parseAbiItem, type Address, type Hex } from "viem";
import { USDC_ADDRESS } from "./config";
import { publicClient } from "./chain";
import type { DB } from "./db";
import { getPayment, setStatus, type PaymentRow } from "./store";

export type ChainReader = {
  /** Timestamp (ms) of the newest block. */
  latestBlockTime(): Promise<number>;
  /** true if USDC has marked this EIP-3009 nonce of `authorizer` as used. */
  authorizationUsed(authorizer: Address, nonce: Hex): Promise<boolean>;
  /** Transaction hash that used the authorization, or null if it cannot be found. */
  findTransaction(authorizer: Address, nonce: Hex, sinceMs: number, untilMs: number): Promise<string | null>;
};

export type SignedAuthorization = { from: Address; to: Address; value: bigint; validBefore: number; nonce: Hex };

export type ReconcileOutcome = "paid" | "not_collected" | "open" | "error" | "skipped";

export type ReconcileSummary = { checked: number; paid: number; notCollected: number; open: number; errors: number };

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;

/** The authorization rm/mc signed for this payment, read from the append-only "signed" event. */
export function signedAuthorization(db: DB, paymentId: string): SignedAuthorization | null {
  const ev = db
    .prepare("SELECT data_json FROM events WHERE payment_id = ? AND type = 'signed' ORDER BY seq DESC LIMIT 1")
    .get(paymentId) as { data_json: string } | undefined;
  if (!ev) return null;
  try {
    const a = (JSON.parse(ev.data_json) as { authorization?: Record<string, unknown> }).authorization ?? {};
    const { from, to, value, validBefore, nonce } = a;
    if (typeof from !== "string" || !HEX_ADDRESS.test(from)) return null;
    if (typeof to !== "string" || !HEX_ADDRESS.test(to)) return null;
    if (typeof nonce !== "string" || !HEX_32.test(nonce)) return null;
    if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
    if (typeof validBefore !== "string" || !/^\d+$/.test(validBefore)) return null;
    return { from: from as Address, to: to as Address, value: BigInt(value), validBefore: Number(validBefore) * 1000, nonce: nonce as Hex };
  } catch {
    return null;
  }
}

/** Status change only if the payment is STILL "unconfirmed" (safe against parallel runs). */
function settleIfStillUnconfirmed(
  db: DB,
  id: string,
  status: "paid" | "failed",
  now: number,
  data: Record<string, unknown>,
  txHash?: string,
): boolean {
  return db.transaction(() => {
    if (getPayment(db, id)?.status !== "unconfirmed") return false;
    setStatus(db, id, status, now, "reconciled", { ...data, status }, txHash ? { tx_hash: txHash } : {});
    return true;
  }).immediate();
}

export async function reconcilePayment(db: DB, chain: ChainReader, paymentId: string, now = Date.now()): Promise<ReconcileOutcome> {
  const row = getPayment(db, paymentId);
  if (!row || row.status !== "unconfirmed") return "skipped";
  const auth = signedAuthorization(db, paymentId);
  if (!auth) return "error";

  let chainTime: number;
  let used: boolean;
  try {
    chainTime = await chain.latestBlockTime(); // 1st: time
    used = await chain.authorizationUsed(auth.from, auth.nonce); // 2nd: state
  } catch {
    return "error";
  }

  if (used) {
    let txHash: string | null = null;
    try {
      txHash = await chain.findTransaction(auth.from, auth.nonce, Number(row.created_at), auth.validBefore);
    } catch {
      txHash = null;
    }
    const ok = settleIfStillUnconfirmed(db, paymentId, "paid", now, {
      result: "collected_on_chain",
      reason: "The blockchain shows that the merchant collected this payment, although it never confirmed it." +
        " The merchant did not deliver its content to rm/mc.",
      txHash,
    }, txHash ?? undefined);
    return ok ? "paid" : "skipped";
  }

  if (chainTime >= auth.validBefore) {
    const ok = settleIfStillUnconfirmed(db, paymentId, "failed", now, {
      result: "expired_unused",
      reason: "The signed authorization expired without being used. Nothing was paid; it no longer counts against your limits.",
      validBefore: auth.validBefore,
      checkedAtBlockTime: chainTime,
    });
    return ok ? "not_collected" : "skipped";
  }
  return "open";
}

export async function reconcileUnconfirmed(db: DB, chain: ChainReader, now = Date.now()): Promise<ReconcileSummary> {
  const rows = db.prepare("SELECT id FROM payments WHERE status = 'unconfirmed' ORDER BY created_at").all() as Array<Pick<PaymentRow, "id">>;
  const summary: ReconcileSummary = { checked: rows.length, paid: 0, notCollected: 0, open: 0, errors: 0 };
  for (const { id } of rows) {
    const r = await reconcilePayment(db, chain, id, now);
    if (r === "paid") summary.paid++;
    else if (r === "not_collected") summary.notCollected++;
    else if (r === "error") summary.errors++;
    else if (r === "open") summary.open++;
  }
  return summary;
}

export function summaryText(s: ReconcileSummary): string {
  if (s.checked === 0) return "No unconfirmed payments to check.";
  const parts = [
    `${s.paid} collected on-chain (now "paid")`,
    `${s.notCollected} expired unused (now "failed", no longer counted)`,
    `${s.open} still open`,
  ];
  if (s.errors) parts.push(`${s.errors} could not be checked (blockchain not reachable)`);
  return `Checked ${s.checked} unconfirmed payment(s): ${parts.join(", ")}.`;
}

// ---------- real blockchain access (Base Sepolia, read-only) ----------

const EIP3009_ABI = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);
const AUTHORIZATION_USED = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const LOG_CHUNK = 200n; // the public Base Sepolia RPC allows at most 200 blocks per log query
const MAX_CHUNKS = 40; // up to 8,000 blocks: validBefore is at most 600 s after signing
const MARGIN_MS = 60_000; // time slack around the window (block timestamps are estimates)
const SAMPLE_BLOCKS = 10_000n; // blocks used to measure the average block time

export function viemChainReader(): ChainReader {
  const client = publicClient();
  return {
    async latestBlockTime() {
      const block = await client.getBlock({ blockTag: "latest" });
      return Number(block.timestamp) * 1000;
    },
    async authorizationUsed(authorizer, nonce) {
      return client.readContract({ address: USDC_ADDRESS, abi: EIP3009_ABI, functionName: "authorizationState", args: [authorizer, nonce] });
    },
    async findTransaction(authorizer, nonce, sinceMs, untilMs) {
      // The authorization can only have been used between signing and validBefore (at most a few
      // minutes), so only that block window is searched. The block time is MEASURED (it changed on
      // Base before and may change again), not assumed.
      const latest = await client.getBlock({ blockTag: "latest" });
      const latestMs = Number(latest.timestamp) * 1000;
      const sample = latest.number > SAMPLE_BLOCKS ? latest.number - SAMPLE_BLOCKS : 0n;
      const older = await client.getBlock({ blockNumber: sample });
      const msPerBlock = Math.max(50, (latestMs - Number(older.timestamp) * 1000) / Number(latest.number - sample || 1n));
      const blockAt = (ms: number) => {
        const back = BigInt(Math.max(0, Math.floor((latestMs - ms) / msPerBlock)));
        return latest.number > back ? latest.number - back : 0n;
      };
      const fromBlock = blockAt(sinceMs - MARGIN_MS);
      const toBlock = blockAt(Math.min(untilMs + MARGIN_MS, latestMs));
      let lo = fromBlock;
      for (let i = 0; i < MAX_CHUNKS && lo <= toBlock; i++) {
        const hi = lo + LOG_CHUNK - 1n < toBlock ? lo + LOG_CHUNK - 1n : toBlock;
        const logs = await client.getLogs({ address: USDC_ADDRESS, event: AUTHORIZATION_USED, args: { authorizer, nonce }, fromBlock: lo, toBlock: hi });
        if (logs[0]?.transactionHash) return logs[0].transactionHash;
        lo = hi + 1n;
      }
      return null;
    },
  };
}

// ---------- background check (web app process) ----------

const INTERVAL_MS = 60_000;

/** Starts a once-per-minute background check. Safe to call many times (starts only once per process). */
export function startReconciler(db: DB, makeChain: () => ChainReader = viemChainReader): void {
  const g = globalThis as { __rmmcReconciler?: ReturnType<typeof setInterval> };
  if (g.__rmmcReconciler) return;
  let running = false;
  g.__rmmcReconciler = setInterval(() => {
    if (running) return;
    const any = db.prepare("SELECT 1 FROM payments WHERE status = 'unconfirmed' LIMIT 1").get();
    if (!any) return;
    running = true;
    reconcileUnconfirmed(db, makeChain())
      .then((s) => { if (s.paid || s.notCollected) console.log(`[rm/mc] ${summaryText(s)}`); })
      .catch(() => {})
      .finally(() => { running = false; });
  }, INTERVAL_MS);
  g.__rmmcReconciler.unref?.();
}
