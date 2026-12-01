/** Request guards for dashboard route handlers. */
import { readCookie, sessionValid } from "./auth";
import type { DB } from "./db";
import { isSameOriginRequest } from "./web-security";

export function hasSession(db: DB, request: Request): boolean {
  return sessionValid(db, readCookie(request.headers.get("cookie")));
}

/** For state-changing POSTs: same origin AND logged in. */
export function guardPost(db: DB, request: Request): Response | null {
  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) {
    return new Response("Forbidden: request did not come from the rm/mc dashboard.", { status: 403 });
  }
  if (!hasSession(db, request)) return redirect("/dashboard/login");
  return null;
}

export function redirect(location: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extraHeaders } });
}

export function isHttps(request: Request): boolean {
  return new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
}
