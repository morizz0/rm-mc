/**
 * Strict validation of an x402 v2 "402 Payment Required" response (header PAYMENT-REQUIRED).
 * Anything unexpected or broken => rejected. Amount and recipient come ONLY from here.
 */
import { z } from "zod";
import { getAddress, isAddress, zeroAddress } from "viem";
import { ALLOWED_NETWORK, USDC_ADDRESS } from "./config";

export const MAX_HEADER_LENGTH = 16 * 1024;
export const MAX_TIMEOUT_SECONDS = 600;

const RequirementSchema = z.object({
  scheme: z.string().max(64),
  network: z.string().max(128),
  asset: z.string().max(128),
  amount: z.string().regex(/^\d{1,30}$/),
  payTo: z.string().max(128),
  maxTimeoutSeconds: z.number().int(),
  extra: z.record(z.string(), z.unknown()).optional().default({}),
});

const PaymentRequiredSchema = z.object({
  x402Version: z.literal(2),
  error: z.string().max(2000).optional(),
  resource: z
    .object({ url: z.string().max(2048), description: z.string().max(2000).optional(), mimeType: z.string().max(200).optional() })
    .passthrough(),
  accepts: z.array(RequirementSchema).min(1).max(20),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export type ValidRequirement = {
  scheme: "exact";
  network: typeof ALLOWED_NETWORK;
  asset: string; // checksummed
  amount: string; // base units, digits only
  payTo: string; // checksummed
  maxTimeoutSeconds: number;
  extra: { name: "USDC"; version: "2" };
};

export type ParsedPaymentRequired = {
  /** The full decoded object, kept for the audit log. */
  raw: z.infer<typeof PaymentRequiredSchema>;
  /** The single requirement we are willing to pay (normalized). */
  requirement: ValidRequirement;
};

export class InvalidPaymentRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPaymentRequiredError";
  }
}

const fail = (msg: string): never => {
  throw new InvalidPaymentRequiredError(msg);
};

/** Decodes and strictly validates the PAYMENT-REQUIRED header value. */
export function parsePaymentRequiredHeader(header: string | undefined | null): ParsedPaymentRequired {
  if (!header) fail("The merchant did not send a PAYMENT-REQUIRED header.");
  const value = header!.trim();
  if (value.length > MAX_HEADER_LENGTH) fail("The PAYMENT-REQUIRED header is too large.");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) fail("The PAYMENT-REQUIRED header is not valid base64.");

  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    return fail("The PAYMENT-REQUIRED header does not contain valid JSON.");
  }

  const parsed = PaymentRequiredSchema.safeParse(json);
  if (!parsed.success) fail("The PAYMENT-REQUIRED header does not match the x402 v2 format.");
  const raw = parsed.data!;

  const reasons: string[] = [];
  for (const r of raw.accepts) {
    const problem = requirementProblem(r);
    if (!problem) return { raw, requirement: normalize(r) };
    reasons.push(problem);
  }
  return fail(`No acceptable payment option offered: ${reasons.join(" | ")}`);
}

function requirementProblem(r: z.infer<typeof RequirementSchema>): string | null {
  if (r.scheme !== "exact") return `scheme "${r.scheme}" is not supported (only "exact")`;
  if (r.network !== ALLOWED_NETWORK) return `network "${r.network}" is not allowed`;
  if (!isAddress(r.asset) || r.asset.toLowerCase() !== USDC_ADDRESS.toLowerCase()) return `asset ${r.asset} is not test USDC`;
  if (!isAddress(r.payTo) || r.payTo.toLowerCase() === zeroAddress) return "recipient address is invalid";
  if (BigInt(r.amount) <= 0n) return "amount must be greater than zero";
  if (r.maxTimeoutSeconds < 1 || r.maxTimeoutSeconds > MAX_TIMEOUT_SECONDS) return "time limit (maxTimeoutSeconds) is out of range";
  if (r.extra.name !== "USDC" || r.extra.version !== "2") return "token domain (extra.name/version) is unexpected";
  const method = r.extra.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") return `transfer method "${String(method)}" is not allowed (only eip3009)`;
  return null;
}

function normalize(r: z.infer<typeof RequirementSchema>): ValidRequirement {
  return {
    scheme: "exact",
    network: ALLOWED_NETWORK,
    asset: getAddress(r.asset),
    amount: r.amount,
    payTo: getAddress(r.payTo),
    maxTimeoutSeconds: r.maxTimeoutSeconds,
    extra: { name: "USDC", version: "2" },
  };
}

/** Field-by-field identity of two requirements (used after an approval: any change => no payment). */
export function sameRequirement(a: ValidRequirement, b: ValidRequirement): boolean {
  return (
    a.scheme === b.scheme &&
    a.network === b.network &&
    a.asset.toLowerCase() === b.asset.toLowerCase() &&
    a.payTo.toLowerCase() === b.payTo.toLowerCase() &&
    a.amount === b.amount &&
    a.maxTimeoutSeconds === b.maxTimeoutSeconds &&
    a.extra.name === b.extra.name &&
    a.extra.version === b.extra.version
  );
}

/**
 * Check used by the last-moment hook: same recipient, network, asset, scheme — amount not higher.
 * Accepts the raw library object (unknown shape) and is defensive about it.
 */
export function hookAllows(selected: unknown, approved: ValidRequirement): { ok: true } | { ok: false; reason: string } {
  const s = selected as Partial<Record<string, unknown>> | null;
  if (!s || typeof s !== "object") return { ok: false, reason: "No payment requirement selected." };
  if (s.scheme !== approved.scheme) return { ok: false, reason: "Payment scheme differs from the approved one." };
  if (s.network !== approved.network) return { ok: false, reason: "Network differs from the approved one." };
  if (typeof s.asset !== "string" || s.asset.toLowerCase() !== approved.asset.toLowerCase()) {
    return { ok: false, reason: "Asset differs from the approved one." };
  }
  if (typeof s.payTo !== "string" || s.payTo.toLowerCase() !== approved.payTo.toLowerCase()) {
    return { ok: false, reason: "Recipient differs from the approved one." };
  }
  if (typeof s.amount !== "string" || !/^\d{1,30}$/.test(s.amount) || BigInt(s.amount) > BigInt(approved.amount)) {
    return { ok: false, reason: "Amount is higher than the approved one." };
  }
  return { ok: true };
}
