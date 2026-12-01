/**
 * Money helpers. Internally every amount is a bigint in USDC base units
 * (6 decimals: 1 USDC = 1_000_000 units, 0.01 USDC = 10_000 units).
 * Never use floating point numbers for amounts.
 */
import { USDC_DECIMALS } from "./config";

const UNIT = 10n ** BigInt(USDC_DECIMALS);
const DECIMAL_RE = /^(\d{1,12})(?:\.(\d{1,6}))?$/;

/** Parses a human USDC string like "0.5" or "2.00" into base units. Throws on anything else. */
export function parseUsdc(input: string): bigint {
  const text = input.trim();
  const match = DECIMAL_RE.exec(text);
  if (!match) {
    throw new Error(`Invalid USDC amount "${input}". Use digits with at most 6 decimals, e.g. "0.50".`);
  }
  const whole = BigInt(match[1] ?? "0");
  const fraction = BigInt((match[2] ?? "").padEnd(USDC_DECIMALS, "0"));
  return whole * UNIT + fraction;
}

/** Parses a base-unit string like "10000" (as used in x402 payment requirements). Throws on anything else. */
export function parseBaseUnits(input: unknown): bigint {
  if (typeof input !== "string" || !/^\d{1,30}$/.test(input)) {
    throw new Error("Invalid base-unit amount: expected a string of digits.");
  }
  return BigInt(input);
}

/** Plain number string with at least 2 decimals, e.g. 500000n -> "0.50", 1234567n -> "1.234567". */
export function formatUsdcNumber(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / UNIT;
  let fraction = (abs % UNIT).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  if (fraction.length < 2) fraction = fraction.padEnd(2, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** Display string for humans, e.g. "0.50 USDC (testnet)". */
export function formatUsdc(units: bigint): string {
  return `${formatUsdcNumber(units)} USDC (testnet)`;
}
