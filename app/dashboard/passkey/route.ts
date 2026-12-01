/**
 * POST /dashboard/passkey — passkey operations for the logged-in owner (same origin only). JSON body:
 *  { op: "owner-options", action: "add-passkey" | "remove-passkey:<id>" }  challenge to confirm an owner action
 *  { op: "approve-options", paymentId }                                   challenge to approve a payment here
 *  { op: "options", stepUp? }                                             registration (stepUp needed once a passkey exists)
 *  { op: "verify", response, label }                                      finish registration
 *  { op: "remove", id, stepUp }                                           remove one passkey (needs a passkey confirmation)
 */
import { clientIp } from "@/lib/auth";
import { hasSession } from "@/lib/dashboard-guard";
import {
  approvalMode, approvalOptions, OWNER_ACTION_ADD, ownerOptions, passkeyContext, registerPasskey,
  registrationOptions, removePasskeyConfirmed,
} from "@/lib/passkey";
import { getRuntime } from "@/lib/runtime";
import { getPayment } from "@/lib/store";
import { isSameOriginRequest, PAYMENT_ID_RE } from "@/lib/web-security";

export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function POST(request: Request) {
  const { db } = getRuntime();
  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) return json({ error: "Forbidden." }, 403);
  if (!hasSession(db, request)) return json({ error: "Please log in again." }, 401);
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 64 * 1024) return json({ error: "Request too large." }, 413);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "Bad request." }, 400);
  const ctx = passkeyContext(process.env.PUBLIC_BASE_URL);
  const actor = `admin (dashboard, ${clientIp(request.headers)})`;

  try {
    switch (body.op) {
      case "owner-options": {
        const action = String(body.action ?? "");
        if (action !== OWNER_ACTION_ADD && !/^remove-passkey:[A-Za-z0-9_-]{1,1024}$/.test(action)) return json({ error: "Bad request." }, 400);
        return json({ options: await ownerOptions(db, ctx, action) });
      }
      case "approve-options": {
        const id = String(body.paymentId ?? "");
        if (!PAYMENT_ID_RE.test(id) || getPayment(db, id)?.status !== "pending_approval") return json({ error: "This payment is not waiting for approval." }, 400);
        const mode = approvalMode(process.env.PUBLIC_BASE_URL);
        if (mode.kind !== "passkey") return json({ error: mode.kind === "demo" ? "No passkey is needed in demo mode." : mode.reason }, 400);
        return json({ options: await approvalOptions(db, mode.ctx, id) });
      }
      case "options":
        return json({ options: await registrationOptions(db, ctx, body.stepUp) });
      case "verify": {
        const r = await registerPasskey(db, ctx, body.response as never, typeof body.label === "string" ? body.label : "", actor);
        return r.ok ? json({ ok: true }) : json({ error: r.reason }, 400);
      }
      case "remove": {
        const id = String(body.id ?? "");
        const r = await removePasskeyConfirmed(db, ctx, id, body.stepUp, actor);
        return r.ok ? json({ ok: true }) : json({ error: r.reason }, 400);
      }
      default:
        return json({ error: "Bad request." }, 400);
    }
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : "Not possible." }, 400);
  }
}
