/**
 * POST /approve/<id>/passkey — passkey challenge for approving THIS payment.
 * Needs the valid one-time link token (checked read-only here; consumed only in /decide).
 */
import { approvalMode, approvalOptions, approvalState } from "@/lib/passkey";
import { getRuntime } from "@/lib/runtime";
import { checkApprovalToken } from "@/lib/store";
import { isSameOriginRequest, PAYMENT_ID_RE } from "@/lib/web-security";

export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!PAYMENT_ID_RE.test(id)) return json({ error: "Not found." }, 404);
  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) return json({ error: "Forbidden." }, 403);
  const body = (await request.json().catch(() => null)) as { t?: unknown } | null;

  const { db } = getRuntime();
  const check = checkApprovalToken(db, id, body?.t);
  if (!check.ok) return json({ error: check.reason }, 400);

  const state = approvalState(db, process.env.PUBLIC_BASE_URL);
  if (state.kind === "demo") return json({ error: "No passkey is needed in demo mode." }, 400);
  if (state.kind === "blocked") return json({ error: state.reason }, 400);
  const mode = approvalMode(process.env.PUBLIC_BASE_URL);
  if (mode.kind !== "passkey") return json({ error: "Not possible." }, 400);
  return json({ options: await approvalOptions(db, mode.ctx, id) });
}
