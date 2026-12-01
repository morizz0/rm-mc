/** POST /dashboard/actions — every change to rules/mode/allowlist/approvals from the dashboard. */
import { clientIp } from "@/lib/auth";
import { runAdminAction } from "@/lib/admin";
import { guardPost, redirect } from "@/lib/dashboard-guard";
import { getRuntime } from "@/lib/runtime";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const { db, deps } = getRuntime();
  const denied = guardPost(db, request);
  if (denied) return denied;
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Bad request", { status: 400 });
  const result = await runAdminAction(db, deps, form, `admin (dashboard, ${clientIp(request.headers)})`);
  const q = new URLSearchParams({ msg: result.message.slice(0, 300), ok: result.ok ? "1" : "0" });
  return redirect(`/dashboard?${q.toString()}`);
}
