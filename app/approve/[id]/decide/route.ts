/**
 * POST /approve/<id>/decide — the ONLY way to approve or decline. Never via GET.
 * Checks: same-origin (CSRF), passkey (always for "approve", except localhost demo mode),
 * valid one-time token (consumed atomically), then pays.
 */
import { payApproved } from "@/lib/pay";
import { getRuntime } from "@/lib/runtime";
import { checkApprovalGate } from "@/lib/passkey";
import { checkApprovalToken, decideApproval, logEvent } from "@/lib/store";
import { isSameOriginRequest, PAYMENT_ID_RE } from "@/lib/web-security";

export const dynamic = "force-dynamic";

function redirectTo(request: Request, path: string): Response {
  // relative Location keeps the browser on whatever host it used (LAN IP or tunnel)
  return new Response(null, { status: 303, headers: { location: path, "cache-control": "no-store" } });
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!PAYMENT_ID_RE.test(id)) return new Response("Not found", { status: 404 });

  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) {
    return new Response("Forbidden: request did not come from the rm/mc approval page.", { status: 403 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const token = form.get("t");
  const action = form.get("action");
  if (action !== "approve" && action !== "decline") return new Response("Bad request", { status: 400 });

  const { db, deps } = getRuntime();

  // "Yes, pay" always needs the passkey (except the clearly marked localhost demo mode).
  if (action === "approve") {
    if (!checkApprovalToken(db, id, token).ok) return redirectTo(request, `/approve/${id}/done?e=1`);
    const gate = await checkApprovalGate(db, process.env.PUBLIC_BASE_URL, id, form.get("passkey"));
    if (!gate.ok) {
      logEvent(db, id, "approval_attempt_refused", { reason: `Passkey: ${gate.reason}` });
      return redirectTo(request, `/approve/${id}/done?e=passkey`);
    }
    logEvent(db, id, gate.passkeyLabel ? "passkey_verified" : "approved_without_passkey_demo", { passkey: gate.passkeyLabel });
  }

  const result = decideApproval(db, id, token, action);
  if (!result.ok) {
    return redirectTo(request, `/approve/${id}/done?e=1`);
  }
  if (action === "approve") {
    await payApproved(deps, id);
  }
  return redirectTo(request, `/approve/${id}/done`);
}

export function GET() {
  return new Response("Method not allowed. Use the buttons on the approval page.", { status: 405, headers: { allow: "POST" } });
}
