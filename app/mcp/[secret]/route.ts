/**
 * MCP endpoint (Streamable HTTP): <PUBLIC_BASE_URL>/mcp/<MCP_PATH_SECRET>
 */
import { createEndpoint } from "@/lib/mcp-endpoint";
import { getRuntime } from "@/lib/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

let serve: ReturnType<typeof createEndpoint> | null = null;

async function handle(request: Request, { params }: { params: Promise<{ secret: string }> }) {
  const { secret } = await params;
  serve ??= createEndpoint(() => getRuntime().deps);
  return serve(request, secret);
}

export { handle as GET, handle as POST, handle as DELETE };
