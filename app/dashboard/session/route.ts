/** POST /dashboard/session — log in (action=login) or log out (action=logout). */
import { SESSION_TTL_MS, clientIp, login, logout, readCookie, sessionCookie } from "@/lib/auth";
import { isHttps, redirect } from "@/lib/dashboard-guard";
import { getRuntime } from "@/lib/runtime";
import { isSameOriginRequest } from "@/lib/web-security";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) {
    return new Response("Forbidden: request did not come from the rm/mc login page.", { status: 403 });
  }
  const { db } = getRuntime();
  const form = await request.formData().catch(() => null);
  if (!form) return new Response("Bad request", { status: 400 });

  if (form.get("action") === "logout") {
    logout(db, readCookie(request.headers.get("cookie")));
    return redirect("/dashboard/login", { "set-cookie": sessionCookie("", 0, isHttps(request)) });
  }

  const result = login(db, form.get("password"), clientIp(request.headers), process.env.ADMIN_PASSWORD);
  if (!result.ok) {
    await new Promise((r) => setTimeout(r, 500)); // slow down guessing
    return redirect(`/dashboard/login?e=${result.locked ? "locked" : "wrong"}`);
  }
  return redirect("/dashboard", { "set-cookie": sessionCookie(result.sessionId, Math.floor(SESSION_TTL_MS / 1000), isHttps(request)) });
}
