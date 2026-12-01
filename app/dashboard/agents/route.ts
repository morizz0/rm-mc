/**
 * POST /dashboard/agents — create an agent access token (owner logged in, same origin only).
 * The plain token is returned ONCE in this response and never stored.
 */
import { createAgentToken } from "@/lib/agents";
import { clientIp } from "@/lib/auth";
import { hasSession } from "@/lib/dashboard-guard";
import { parseUsdc } from "@/lib/money";
import { getRuntime } from "@/lib/runtime";
import { isSameOriginRequest } from "@/lib/web-security";

export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function POST(request: Request) {
  const { db } = getRuntime();
  if (!isSameOriginRequest(request.headers, process.env.PUBLIC_BASE_URL)) return json({ error: "Forbidden." }, 403);
  if (!hasSession(db, request)) return json({ error: "Please log in again." }, 401);
  const body = (await request.json().catch(() => null)) as { name?: unknown; dailyLimit?: unknown } | null;
  if (!body || typeof body.name !== "string") return json({ error: "Bad request." }, 400);
  try {
    const limitText = typeof body.dailyLimit === "string" ? body.dailyLimit.trim() : "";
    const limit = limitText ? parseUsdc(limitText) : null;
    const { agent, token } = createAgentToken(db, body.name, limit, `admin (dashboard, ${clientIp(request.headers)})`);
    return json({ name: agent.name, token });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : "Could not create the token." }, 400);
  }
}
