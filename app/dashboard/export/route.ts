/** GET /dashboard/export?format=csv|json&what=payments|events|rules — read-only, login required. */
import { hasSession } from "@/lib/dashboard-guard";
import { eventLog, paymentLog, ruleChangeLog, toCsv } from "@/lib/report";
import { getRuntime } from "@/lib/runtime";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { db } = getRuntime();
  if (!hasSession(db, request)) return new Response("Login required", { status: 401 });
  const url = new URL(request.url);
  const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
  const what = url.searchParams.get("what") ?? "payments";

  const rows =
    what === "events" ? eventLog(db, 100_000) : what === "rules" ? ruleChangeLog(db, 100_000) : paymentLog(db, 100_000);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const name = `rm-mc-${what === "events" || what === "rules" ? what : "payments"}-${stamp}.${format}`;

  const body = format === "csv" ? toCsv(rows as Array<Record<string, unknown>>) : JSON.stringify(rows, null, 2);
  return new Response(body, {
    headers: {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
}
