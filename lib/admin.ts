/**
 * Dashboard actions. The ONLY place where rules, mode, allowlist and approvals can be changed
 * (besides the one-time phone link for approvals). Never reachable via MCP.
 */
import { isAddress } from "viem";
import { revokeAgentToken, setAgentLimit, setPathOnlyAllowed } from "./agents";
import { emergencyStopAlert } from "./alerts";
import type { DB } from "./db";
import { formatUsdcNumber, parseUsdc } from "./money";
import { payApproved, type PayDeps } from "./pay";
import type { Mode, Rules, UnknownRecipientPolicy } from "./policy";
import { checkApprovalGate } from "./passkey";
import { reconcileUnconfirmed, summaryText, viemChainReader } from "./reconcile";
import { addToAllowlist, adminDecide, getAllowlist, getRules, logEvent, removeFromAllowlist, updateRules } from "./store";
import { PAYMENT_ID_RE } from "./web-security";

export type ActionResult = { ok: boolean; message: string };

const MODES: Mode[] = ["always_ask", "autonomous", "stopped"];
const UNKNOWN: UnknownRecipientPolicy[] = ["approval", "reject"];

function field(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === "string" ? v.trim() : "";
}

export async function runAdminAction(
  db: DB,
  deps: PayDeps,
  form: FormData,
  actor: string,
  publicBaseUrl: string | undefined = process.env.PUBLIC_BASE_URL,
): Promise<ActionResult> {
  const action = field(form, "action");
  try {
    switch (action) {
      case "emergency_stop": {
        updateRules(db, { ...getRules(db), mode: "stopped" }, actor);
        await emergencyStopAlert(db, deps.alert);
        return { ok: true, message: "Emergency stop is ON. All payments are blocked." };
      }
      case "resume": {
        updateRules(db, { ...getRules(db), mode: "autonomous" }, actor);
        return { ok: true, message: 'Payments resumed (mode "autonomous").' };
      }
      case "update_rules": {
        const mode = field(form, "mode") as Mode;
        const unknownRecipient = field(form, "unknownRecipient") as UnknownRecipientPolicy;
        if (!MODES.includes(mode) || !UNKNOWN.includes(unknownRecipient)) return { ok: false, message: "Invalid mode or setting." };
        const next: Rules = {
          mode,
          unknownRecipient,
          autonomousLimit: parseUsdc(field(form, "autonomousLimit")),
          maxPerPayment: parseUsdc(field(form, "maxPerPayment")),
          dailyLimit: parseUsdc(field(form, "dailyLimit")),
          perRecipientDailyLimit: parseUsdc(field(form, "perRecipientDailyLimit")),
        };
        const wasStopped = getRules(db).mode === "stopped";
        updateRules(db, next, actor);
        if (next.mode === "stopped" && !wasStopped) await emergencyStopAlert(db, deps.alert);
        return { ok: true, message: "Rules saved." };
      }
      case "allowlist_add": {
        const address = field(form, "address");
        const label = field(form, "label") || "Unnamed";
        if (!isAddress(address)) return { ok: false, message: "That is not a valid address (0x… with 40 hex characters)." };
        if (getAllowlist(db).some((a) => a.address === address.toLowerCase())) return { ok: false, message: "Address is already on the allowlist." };
        addToAllowlist(db, address, label, actor);
        return { ok: true, message: "Address added to the allowlist." };
      }
      case "allowlist_remove": {
        removeFromAllowlist(db, field(form, "address"), actor);
        return { ok: true, message: "Address removed from the allowlist." };
      }
      case "approve":
      case "decline": {
        const id = field(form, "paymentId");
        if (!PAYMENT_ID_RE.test(id)) return { ok: false, message: "Unknown payment." };
        if (action === "approve") {
          // The dashboard password alone is not enough to pay: the passkey is required here too.
          const gate = await checkApprovalGate(db, publicBaseUrl, id, form.get("passkey"));
          if (!gate.ok) return { ok: false, message: `Not approved: ${gate.reason}` };
          logEvent(db, id, gate.passkeyLabel ? "passkey_verified" : "approved_without_passkey_demo", { passkey: gate.passkeyLabel, via: "dashboard" });
        }
        const r = adminDecide(db, id, action, actor);
        if (!r.ok) return { ok: false, message: r.reason };
        if (action === "decline") return { ok: true, message: "Payment declined." };
        const paid = await payApproved(deps, id);
        return paid.status === "paid"
          ? { ok: true, message: "Approved and paid." }
          : { ok: false, message: `Approved, but not paid: ${paid.ruleReason}` };
      }
      case "agent_revoke": {
        return revokeAgentToken(db, field(form, "agentId"), actor)
          ? { ok: true, message: "Access token revoked. That agent can no longer connect." }
          : { ok: false, message: "Unknown agent." };
      }
      case "agent_limit": {
        const text = field(form, "dailyLimit");
        const ok = setAgentLimit(db, field(form, "agentId"), text ? parseUsdc(text) : null, actor);
        return ok ? { ok: true, message: "Agent limit saved." } : { ok: false, message: "Unknown agent." };
      }
      case "path_only": {
        const allow = field(form, "allow") === "true";
        setPathOnlyAllowed(db, allow, actor);
        return {
          ok: true,
          message: allow
            ? "Connections without an access token are allowed again (secret path only)."
            : "From now on every AI connection needs an access token.",
        };
      }
      case "reconcile": {
        const s = await reconcileUnconfirmed(db, deps.chain ?? viemChainReader());
        return { ok: s.errors === 0, message: summaryText(s) };
      }
      default:
        return { ok: false, message: "Unknown action." };
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Action failed." };
  }
}

export function rulesForForm(r: Rules) {
  return {
    mode: r.mode,
    unknownRecipient: r.unknownRecipient,
    autonomousLimit: formatUsdcNumber(r.autonomousLimit),
    maxPerPayment: formatUsdcNumber(r.maxPerPayment),
    dailyLimit: formatUsdcNumber(r.dailyLimit),
    perRecipientDailyLimit: formatUsdcNumber(r.perRecipientDailyLimit),
  };
}
