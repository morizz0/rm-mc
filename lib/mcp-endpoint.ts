/**
 * The /mcp/<secret> HTTP endpoint logic (framework-independent, testable).
 *
 * Demo protection: the endpoint lives under a long random path from .env (MCP_PATH_SECRET).
 * Wrong path => 404, so the endpoint's existence is not revealed. On top of that, each agent can use
 * its own access token (Authorization: Bearer …, see lib/agents.ts). The owner decides in the dashboard
 * whether connections WITHOUT a token are still allowed.
 */
import { timingSafeEqual } from "node:crypto";
import {
  createMcpHandler, hostHeaderValidationResponse, isLegacyRequest, localhostAllowedHostnames, localhostAllowedOrigins,
  originValidationResponse, WebStandardStreamableHTTPServerTransport, type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { agentForToken, bearerToken, pathOnlyAllowed, type Agent } from "./agents";
import { buildMcpServer } from "./mcp";
import type { PayDeps } from "./pay";

export function secretMatches(given: string, expected: string | undefined): boolean {
  if (!expected || expected.length < 24) return false; // misconfigured => closed
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function hostOf(url: string | undefined): string[] {
  try {
    return url ? [new URL(url).hostname] : [];
  } catch {
    return [];
  }
}

export function allowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.MCP_ALLOWED_HOSTS || "").split(",").map((h) => h.trim()).filter(Boolean);
  return [...localhostAllowedHostnames(), ...hostOf(env.PUBLIC_BASE_URL), ...extra];
}

const MAX_BODY = 64 * 1024;

export function createEndpoint(getDeps: () => PayDeps, env: NodeJS.ProcessEnv = process.env) {
  // Modern clients (MCP 2026-07-28): per-request, plain JSON responses (no SSE — free tunnels such as
  // Cloudflare Quick Tunnels do not support SSE, and our tools return one result anyway).
  // (built per request, because each request may come from a different agent)
  const modern = (deps: () => PayDeps): McpHttpHandler =>
    createMcpHandler(() => buildMcpServer(deps), {
      legacy: "reject",
      responseMode: "json",
      maxRequestBodySize: MAX_BODY,
      onerror: (err) => console.error("[mcp]", err.message),
    });

  // 2025-era clients (today's Claude.ai / ChatGPT connectors): stateless, also plain JSON.
  async function legacy(request: Request, deps: () => PayDeps): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed.", { status: 405, headers: { allow: "POST" } });
    }
    const server = buildMcpServer(deps);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }

  const unauthorized = (message: string) =>
    new Response(JSON.stringify({ error: message }), {
      status: 401,
      headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="rm-mc"' },
    });

  return async function serve(request: Request, secret: string): Promise<Response> {
    if (!secretMatches(secret, env.MCP_PATH_SECRET)) return new Response("Not found", { status: 404 });
    const hosts = allowedHosts(env);
    const rejected =
      hostHeaderValidationResponse(request, hosts) ??
      originValidationResponse(request, [...localhostAllowedOrigins(), ...hosts]);
    if (rejected) return rejected;

    // Who is calling? An agent token (Authorization: Bearer …) identifies the agent. Without a token,
    // access works only while the owner allows "secret path only" in the dashboard.
    const base = getDeps();
    const token = bearerToken(request.headers);
    let agent: Agent | null = null;
    if (request.headers.get("authorization") !== null) {
      agent = token ? agentForToken(base.db, token) : null;
      if (!agent) return unauthorized("Invalid or revoked access token.");
    } else if (!pathOnlyAllowed(base.db)) {
      return unauthorized("An access token is required. Create one in the rm/mc dashboard (Agents).");
    }
    const depsForRequest = () => ({ ...getDeps(), agent: agent ? { id: agent.id, name: agent.name } : null });

    if (await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_BODY })) return legacy(request, depsForRequest);
    return modern(depsForRequest).fetch(request);
  };
}
