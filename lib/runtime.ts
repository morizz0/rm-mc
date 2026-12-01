/**
 * Builds the shared runtime (DB + payment dependencies) from .env. Used by scripts and the web app.
 */
import { isHex } from "viem";
import { assertTestnetOnly, loadEnv } from "./config";
import { openDb, type DB } from "./db";
import { ntfyAlerter, ntfyNotifier } from "./notify";
import type { PayDeps } from "./pay";
import { startReconciler } from "./reconcile";
import { ensureDefaults } from "./store";

let cached: { db: DB; deps: PayDeps } | null = null;

export function merchantDemoOrigin(): string {
  return process.env.MERCHANT_DEMO_URL || `http://localhost:${process.env.MERCHANT_PORT || 4021}`;
}

export function getRuntime(): { db: DB; deps: PayDeps } {
  if (cached) return cached;
  loadEnv();
  assertTestnetOnly();
  const key = process.env.AGENT_PRIVATE_KEY;
  if (!key || !isHex(key) || key.length !== 66) {
    throw new Error("AGENT_PRIVATE_KEY is missing or malformed in .env — run `npm run wallets` first.");
  }
  const db = openDb();
  ensureDefaults(db, process.env.MERCHANT_ADDRESS);
  startReconciler(db);
  cached = {
    db,
    deps: {
      db,
      agentPrivateKey: key as `0x${string}`,
      allowedLocalOrigins: [merchantDemoOrigin()],
      publicBaseUrl: process.env.PUBLIC_BASE_URL || "http://localhost:3000",
      notify: ntfyNotifier(),
      alert: ntfyAlerter(),
    },
  };
  return cached;
}
