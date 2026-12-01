/**
 * rm/mc payment flow (x402 v2, Base Sepolia only).
 *
 *  requestPayment()  — called for a new agent request:
 *     1. SSRF-safe GET of the merchant URL (by the SERVER, not the agent)
 *     2. strict validation of the 402 response (PAYMENT-REQUIRED)
 *     3. policy engine + atomic reservation  -> authorized | pending_approval | rejected
 *     4. authorized -> payNow()
 *
 *  payApproved()     — called after the human approved (step 4) -> payNow()
 *
 *  payNow() is the ONE AND ONLY code path in rm/mc that creates a payment signature.
 *  It always: claims the payment atomically (re-checking current rules), re-fetches the 402,
 *  requires it to be identical to the checked/approved snapshot, signs through an x402 client
 *  with spendControls + onBeforePaymentCreation hook, and logs everything.
 */
import { createHash } from "node:crypto";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { ALLOWED_NETWORK, assertTestnetOnly } from "./config";
import type { DB } from "./db";
import { formatUsdcNumber } from "./money";
import { checkDailyLimitAlert } from "./alerts";
import { approvalUrl, type Alerter, type Notifier } from "./notify";
import type { ChainReader } from "./reconcile";
import { safeGet, UrlNotAllowedError, type SafeGet } from "./safe-http";
import {
  claimForPayment, evaluateAndReserve, getPayment, getRules, logEvent, recordRejectedRequest, setStatus, type PaymentStatus,
} from "./store";
import {
  hookAllows, InvalidPaymentRequiredError, parsePaymentRequiredHeader, sameRequirement, type ValidRequirement,
} from "./x402-validate";

export const MAX_REASON_LENGTH = 500;
export const MAX_MERCHANT_RESPONSE = 16 * 1024;
export const MAX_REQUESTS_PER_WINDOW = 60;
export const REQUEST_WINDOW_MS = 10 * 60 * 1000;

export type PayDeps = {
  db: DB;
  /** Agent wallet private key (from .env). Never logged, never returned. */
  agentPrivateKey: `0x${string}`;
  /** Origins that may be on localhost/private network, e.g. the demo merchant. */
  allowedLocalOrigins: readonly string[];
  /** Injected for tests; defaults to the SSRF-safe client. */
  httpGet?: SafeGet;
  /** Base URL the phone uses to reach the approval page (PUBLIC_BASE_URL). */
  publicBaseUrl?: string;
  /** Sends the approval push. Receives the secret link — the ONLY place the token goes. */
  notify?: Notifier;
  now?: () => number;
  /** Read-only blockchain access for reconciling "unconfirmed" payments (injected in tests). */
  chain?: ChainReader;
  /** Warning push without details (80 % of the daily limit, emergency stop). */
  alert?: Alerter;
  /** The authenticated agent (from its access token) making this request; null = secret path only / CLI. */
  agent?: { id: string; name: string } | null;
};

export type PaymentOutcome = {
  paymentId: string;
  status: PaymentStatus;
  amount: bigint | null;
  recipient: string | null;
  ruleReason: string;
  txHash?: string;
  merchantResponse?: string;
  approvalExpiresAt?: number | null;
};

export type PaymentRequestInput = { url: string; agentMaxAmount: bigint; agentReason: string };

/** Plain text only, bounded length. */
export function sanitizeReason(reason: string): string {
  return reason.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, MAX_REASON_LENGTH);
}

async function fetchRequirement(deps: PayDeps, url: string) {
  const get = deps.httpGet ?? safeGet;
  const res = await get(url, { allowedLocalOrigins: deps.allowedLocalOrigins });
  if (res.status !== 402) {
    throw new InvalidPaymentRequiredError(`Expected HTTP 402 (payment required) from the merchant, got HTTP ${res.status}.`);
  }
  return parsePaymentRequiredHeader(res.headers["payment-required"]);
}

export async function requestPayment(deps: PayDeps, input: PaymentRequestInput): Promise<PaymentOutcome> {
  assertTestnetOnly();
  const now = deps.now ?? Date.now;
  const agentReason = sanitizeReason(input.agentReason);
  const base = { url: input.url, agentReason, agentMaxAmount: input.agentMaxAmount, agentId: deps.agent?.id ?? null, agentName: deps.agent?.name ?? null };

  // Flood protection: every request makes the server call an outside URL, so cap the request rate.
  const recent = deps.db
    .prepare("SELECT COUNT(*) AS n FROM payments WHERE created_at > ?")
    .get(now() - REQUEST_WINDOW_MS) as { n: bigint };
  if (Number(recent.n) >= MAX_REQUESTS_PER_WINDOW) {
    const reason = `Too many payment requests: at most ${MAX_REQUESTS_PER_WINDOW} per ${REQUEST_WINDOW_MS / 60_000} minutes. Try again later.`;
    const id = recordRejectedRequest(deps.db, { ...base, rule: "request_rate_limit", reason }, now());
    return { paymentId: id, status: "rejected", amount: null, recipient: null, ruleReason: reason };
  }

  if (input.agentMaxAmount <= 0n) {
    const id = recordRejectedRequest(deps.db, { ...base, rule: "agent_max_amount", reason: "The maximum amount must be greater than zero." }, now());
    return { paymentId: id, status: "rejected", amount: null, recipient: null, ruleReason: "The maximum amount must be greater than zero." };
  }

  // 1 + 2: fetch and strictly validate the 402
  let parsed;
  try {
    parsed = await fetchRequirement(deps, input.url);
  } catch (err) {
    const known = err instanceof UrlNotAllowedError || err instanceof InvalidPaymentRequiredError;
    const reason = known ? (err as Error).message : "The merchant could not be reached or answered unexpectedly.";
    const rule = err instanceof UrlNotAllowedError ? "url_not_allowed" : "invalid_402";
    const id = recordRejectedRequest(deps.db, { ...base, rule, reason }, now());
    return { paymentId: id, status: "rejected", amount: null, recipient: null, ruleReason: reason };
  }
  const req = parsed.requirement;
  logEvent(deps.db, null, "payment_required_received", { url: input.url, paymentRequired: parsed.raw }, now());

  // 3: policy + atomic reservation (amount and recipient from the verified 402 only)
  const reserved = evaluateAndReserve(
    deps.db,
    {
      network: req.network,
      asset: req.asset,
      amount: BigInt(req.amount),
      recipient: req.payTo,
      agentMaxAmount: input.agentMaxAmount,
      url: input.url,
      agentReason,
      requirement: req,
      agentId: deps.agent?.id ?? null,
    },
    now(),
  );

  const outcome: PaymentOutcome = {
    paymentId: reserved.paymentId,
    status: reserved.status,
    amount: BigInt(req.amount),
    recipient: req.payTo,
    ruleReason: reserved.policy.reason,
    approvalExpiresAt: reserved.approvalExpiresAt,
  };

  // 80 % warning (best effort, never blocks the payment).
  if (reserved.status !== "rejected") await checkDailyLimitAlert(deps.db, deps.alert, now()).catch(() => false);

  if (reserved.status === "pending_approval" && reserved.approvalToken) {
    // The token leaves this function ONLY towards the owner's phone — never in the return value.
    try {
      if (!deps.notify || !deps.publicBaseUrl) throw new Error("Push notifications are not configured.");
      await deps.notify({
        paymentId: reserved.paymentId,
        approvalUrl: approvalUrl(deps.publicBaseUrl, reserved.paymentId, reserved.approvalToken),
        expiresAt: reserved.approvalExpiresAt ?? now(),
      });
      logEvent(deps.db, reserved.paymentId, "notification_sent", { channel: "ntfy" }, now());
    } catch (err) {
      logEvent(deps.db, reserved.paymentId, "notification_failed", { error: err instanceof Error ? err.message : "unknown" }, now());
    }
    return outcome;
  }
  if (reserved.status !== "authorized") return outcome;

  // 4: pay
  return { ...outcome, ...(await payNow(deps, reserved.paymentId)) };
}

/** Pays a payment the human has approved (status "approved"). */
export async function payApproved(deps: PayDeps, paymentId: string) {
  return payNow(deps, paymentId);
}

/**
 * x402 client used by payNow: only Base Sepolia, only the approved requirement,
 * built-in spendControls ALWAYS on (second safety net), last-moment hook (third safety net).
 * Exported for tests only — signing still happens exclusively inside payNow().
 */
export function buildX402Client(
  account: ReturnType<typeof privateKeyToAccount>,
  approved: ValidRequirement,
  maxPerPayment: bigint,
  onHook: (selected: unknown, verdict: ReturnType<typeof hookAllows>) => void = () => {},
): x402HTTPClient {
  const client = new x402Client((_version, options) => {
    const match = options.find((o) => hookAllows(o, approved).ok);
    if (!match) throw new Error("No payment option matches the approved requirement.");
    return match;
  });
  client.setSpendControls({ maxAmountPerPayment: `$${formatUsdcNumber(maxPerPayment)}` });
  client.register(ALLOWED_NETWORK, new ExactEvmScheme(account));
  client.onBeforePaymentCreation(async (ctx) => {
    const verdict = hookAllows(ctx.selectedRequirements, approved);
    onHook(ctx.selectedRequirements, verdict);
    return verdict.ok ? undefined : { abort: true as const, reason: verdict.reason };
  });
  return new x402HTTPClient(client);
}

/**
 * THE ONLY SIGNING PATH. Do not add another one.
 */
async function payNow(
  deps: PayDeps,
  paymentId: string,
): Promise<Pick<PaymentOutcome, "status" | "txHash" | "merchantResponse" | "ruleReason">> {
  assertTestnetOnly();
  const now = deps.now ?? Date.now;
  const db = deps.db;

  // Atomic claim (+ re-check of the current rules). Only one caller can win.
  const claim = claimForPayment(db, paymentId, now());
  if (!claim.ok) {
    // Either the current rules said no (already recorded as "rejected"), or someone else is
    // already paying / has paid this one (double click) — report the real current status.
    return { status: getPayment(db, paymentId)?.status ?? "rejected", ruleReason: claim.reason };
  }
  const row = claim.row;
  const approved = JSON.parse(row.requirement_json) as ValidRequirement;

  const fail = (status: "failed" | "rejected", reason: string, data: unknown = {}) => {
    setStatus(db, paymentId, status, now(), status === "failed" ? "payment_failed" : "decision", { reason, ...((data as object) ?? {}), status });
    return { status, ruleReason: reason } as const;
  };

  // Re-fetch: requirements must be IDENTICAL to the checked / approved snapshot.
  let fresh;
  try {
    fresh = await fetchRequirement(deps, row.url);
  } catch (err) {
    return fail("failed", err instanceof Error ? err.message : "Merchant could not be reached.");
  }
  logEvent(db, paymentId, "payment_required_received", { paymentRequired: fresh.raw, phase: "before_signing" }, now());
  if (!sameRequirement(fresh.requirement, approved)) {
    return fail("rejected", "The merchant changed the payment requirements (amount, recipient or terms). Nothing was paid; a new request and approval are needed.", {
      approved,
      fresh: fresh.requirement,
    });
  }

  const account = privateKeyToAccount(deps.agentPrivateKey);
  const httpClient = buildX402Client(account, approved, getRules(db).maxPerPayment, (selected, verdict) =>
    logEvent(db, paymentId, "before_signing_hook", { selected, verdict }, now()),
  );

  // Sign (local, no network) — only with the verified requirement.
  let payload;
  try {
    payload = await httpClient.createPaymentPayload({ ...fresh.raw, accepts: [fresh.requirement] } as never);
  } catch (err) {
    return fail("failed", `Signing was refused: ${err instanceof Error ? err.message : "unknown reason"}`);
  }

  // Belt and braces: what was signed must match what was approved.
  const auth = (payload.payload as { authorization?: Record<string, unknown> }).authorization ?? {};
  const signedOk =
    hookAllows(payload.accepted, approved).ok &&
    typeof auth.to === "string" && auth.to.toLowerCase() === approved.payTo.toLowerCase() &&
    typeof auth.value === "string" && BigInt(auth.value) <= BigInt(approved.amount) &&
    typeof auth.from === "string" && auth.from.toLowerCase() === account.address.toLowerCase();
  const signature = String((payload.payload as { signature?: unknown }).signature ?? "");
  logEvent(db, paymentId, "signed", {
    accepted: payload.accepted,
    authorization: auth,
    signatureSha256: createHash("sha256").update(signature).digest("hex"),
    checkPassed: signedOk,
  }, now());
  if (!signedOk) return fail("failed", "The created signature does not match the approved payment. It was not sent.");

  // From here on the signed authorization leaves rm/mc. If the merchant does not confirm, the money
  // may still be collected (until validBefore), so the payment must keep counting against the limits.
  const validBefore = typeof auth.validBefore === "string" ? Number(auth.validBefore) * 1000 : null;
  const unconfirmed = (why: string) => {
    const reason =
      `${why} The signed payment authorization was already handed to the merchant and could still be collected` +
      `${validBefore ? ` until ${new Date(validBefore).toISOString()}` : ""}. It keeps counting against your limits. ` +
      "rm/mc checks the blockchain automatically and updates the status.";
    setStatus(db, paymentId, "unconfirmed", now(), "payment_unconfirmed", { reason, validBefore, status: "unconfirmed" });
    return { status: "unconfirmed" as const, ruleReason: reason };
  };

  // Send the paid request.
  let res;
  try {
    res = await (deps.httpGet ?? safeGet)(row.url, {
      allowedLocalOrigins: deps.allowedLocalOrigins,
      headers: httpClient.encodePaymentSignatureHeader(payload),
    });
  } catch {
    return unconfirmed("The merchant could not be reached while sending the payment.");
  }

  let settle: { success: boolean; transaction?: string; network?: string; errorReason?: string } | null = null;
  try {
    settle = httpClient.getPaymentSettleResponse((name) => res.headers[name.toLowerCase()]);
  } catch {
    settle = null;
  }
  logEvent(db, paymentId, "settlement_response", { httpStatus: res.status, settle }, now());

  const merchantResponse = res.body.slice(0, MAX_MERCHANT_RESPONSE);
  if (res.status >= 200 && res.status < 300 && settle?.success && settle.transaction && settle.network === ALLOWED_NETWORK) {
    setStatus(db, paymentId, "paid", now(), "paid", { txHash: settle.transaction }, { tx_hash: settle.transaction, merchant_response: merchantResponse });
    return { status: "paid", txHash: settle.transaction, merchantResponse, ruleReason: row.rule_reason };
  }
  return unconfirmed(`The merchant did not confirm the payment (HTTP ${res.status}${settle?.errorReason ? `, ${settle.errorReason}` : ""}).`);
}
