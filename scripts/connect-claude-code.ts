/**
 * npm run connect-claude-code [-- <base url>]
 *
 * Creates an access token for the agent "Claude Code" and registers rm/mc in Claude Code
 * (project-local) with that token — without ever printing the token or the secret MCP path.
 * Default base url: http://localhost:3000
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAgentToken } from "../lib/agents";
import { getRuntime } from "../lib/runtime";

const base = (process.argv[2] || "http://localhost:3000").replace(/\/+$/, "");
const secret = process.env.MCP_PATH_SECRET;

function claudeCli(): string {
  const local = join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  return existsSync(local) ? local : "claude";
}

function mask(text: string, ...secrets: string[]): string {
  return secrets.filter(Boolean).reduce((t, s) => t.split(s).join("<hidden>"), text);
}

const { db } = getRuntime(); // loads .env
if (!process.env.MCP_PATH_SECRET || (process.env.MCP_PATH_SECRET ?? "").length < 24) {
  console.error("MCP_PATH_SECRET is missing in .env — run `npm run secrets` first.");
  process.exit(1);
}
const { token } = createAgentToken(db, "Claude Code", null, "owner (command line)");
const url = `${base}/mcp/${process.env.MCP_PATH_SECRET ?? secret}`;
const cli = claudeCli();
try {
  try {
    execFileSync(cli, ["mcp", "remove", "rm-mc", "--scope", "local"], { stdio: "pipe" });
  } catch {
    /* was not registered */
  }
  const out = execFileSync(cli, ["mcp", "add", "--transport", "http", "--scope", "local", "rm-mc", url, "--header", `Authorization: Bearer ${token}`], {
    encoding: "utf8",
    stdio: "pipe",
  });
  console.log(mask(out, token, process.env.MCP_PATH_SECRET ?? "").trim());
  console.log('\nDone. Claude Code (in this folder) now uses rm/mc with its own token "Claude Code".');
  console.log("You can see and revoke it in the dashboard under Agents.");
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("Could not register with Claude Code:", mask(msg, token, process.env.MCP_PATH_SECRET ?? "").slice(0, 300));
  process.exit(1);
}
