/**
 * Central, hard-coded network constants for rm/mc.
 *
 * rm/mc is a TESTNET-ONLY prototype. The only allowed network is Base Sepolia
 * (CAIP-2 id eip155:84532) and the only allowed asset is Circle's test USDC on it.
 */
import { existsSync } from "node:fs";

export const ALLOWED_NETWORK = "eip155:84532" as const;
export const ALLOWED_CHAIN_ID = 84532 as const;
export const USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
export const USDC_DECIMALS = 6 as const;
export const EXPLORER_URL = "https://sepolia.basescan.org" as const;
export const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator" as const;

export class TestnetOnlyError extends Error {
  constructor(network: string) {
    super(
      `rm/mc refuses to start: network "${network}" is configured, but this prototype ` +
        `only runs on the Base Sepolia testnet (${ALLOWED_NETWORK}). ` +
        `Real-money networks such as Base Mainnet (eip155:8453) are blocked on purpose. ` +
        `Fix X402_NETWORK in your .env file.`,
    );
    this.name = "TestnetOnlyError";
  }
}

/**
 * Hard lock: throws if anything other than Base Sepolia is configured.
 * Call this at the start of every entry point (scripts, servers, app).
 */
export function assertTestnetOnly(network: string | undefined = process.env.X402_NETWORK): typeof ALLOWED_NETWORK {
  const value = (network ?? ALLOWED_NETWORK).trim();
  if (value !== ALLOWED_NETWORK) {
    throw new TestnetOnlyError(value);
  }
  return ALLOWED_NETWORK;
}

/** Loads .env from the project root if present (Node's built-in loader, no extra package). */
export function loadEnv(path = ".env"): void {
  // Inside Next.js, .env is already loaded by the framework.
  if (process.env.NEXT_RUNTIME) return;
  if (existsSync(/*turbopackIgnore: true*/ path)) {
    process.loadEnvFile(/*turbopackIgnore: true*/ path);
  }
}

export function explorerTxUrl(txHash: string): string {
  return `${EXPLORER_URL}/tx/${txHash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${EXPLORER_URL}/address/${address}`;
}
