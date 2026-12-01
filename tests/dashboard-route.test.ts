/** The real dashboard route handlers: login, CSRF, session requirement, export. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";

const BASE = "http://192.168.1.50:3000";
const PW = "test-admin-password-123";
let dir: string;
let session: typeof import("../app/dashboard/session/route");
let actions: typeof import("../app/dashboard/actions/route");
let exporter: typeof import("../app/dashboard/export/route");
let rt: typeof import("../lib/runtime");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rm-mc-dash-"));
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, "t.db"), AGENT_PRIVATE_KEY: generatePrivateKey(), PUBLIC_BASE_URL: BASE,
    ADMIN_PASSWORD: PW, X402_NETWORK: "eip155:84532", NEXT_RUNTIME: "nodejs",
    MERCHANT_ADDRESS: "0x9Ca07AFc39c10FC2C3341Cd640f8E1D3abD2Ea10",
  });
  rt = await import("../lib/runtime");
  session = await import("../app/dashboard/session/route");
  actions = await import("../app/dashboard/actions/route");
  exporter = await import("../app/dashboard/export/route");
});
afterAll(() => {
  rt.getRuntime().db.close();
  rmSync(dir, { recursive: true, force: true });
});

const SAME = { origin: BASE, host: "192.168.1.50:3000", "sec-fetch-site": "same-origin" };
const post = (mod: { POST: (r: Request) => Promise<Response> }, path: string, body: Record<string, string>, headers: Record<string, string>) =>
  mod.POST(new Request(BASE + path, { method: "POST", body: new URLSearchParams(body), headers }));

async function loginCookie(ip = "1.1.1.1"): Promise<string> {
  const res = await post(session, "/dashboard/session", { action: "login", password: PW }, { ...SAME, "x-forwarded-for": ip });
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toMatch(/HttpOnly/);
  expect(setCookie).toMatch(/SameSite=Strict/);
  return setCookie.split(";")[0]!;
}

describe("dashboard routes", () => {
  it("login with the wrong password fails, with the right one sets a session cookie", async () => {
    const bad = await post(session, "/dashboard/session", { action: "login", password: "nope" }, { ...SAME, "x-forwarded-for": "2.2.2.2" });
    expect(bad.headers.get("location")).toBe("/dashboard/login?e=wrong");
    expect(bad.headers.get("set-cookie")).toBeNull();
    expect(await loginCookie()).toMatch(/^rmmc_session=.{20,}/);
  });

  it("a login form posted from a foreign site is refused", async () => {
    const res = await post(session, "/dashboard/session", { action: "login", password: PW }, { origin: "https://evil.example", host: "192.168.1.50:3000" });
    expect(res.status).toBe(403);
  });

  it("changing rules needs a session", async () => {
    const res = await post(actions, "/dashboard/actions", { action: "emergency_stop" }, SAME);
    expect(res.headers.get("location")).toBe("/dashboard/login");
    expect(rt.getRuntime().deps.db.prepare("SELECT mode FROM rules").get()).toEqual({ mode: "autonomous" });
  });

  it("changing rules from a foreign site is refused even with a valid session cookie (CSRF)", async () => {
    const cookie = await loginCookie();
    const res = await post(actions, "/dashboard/actions", { action: "emergency_stop" }, { origin: "https://evil.example", host: "192.168.1.50:3000", cookie });
    expect(res.status).toBe(403);
  });

  it("with session + same origin the emergency stop works", async () => {
    const cookie = await loginCookie();
    const res = await post(actions, "/dashboard/actions", { action: "emergency_stop" }, { ...SAME, cookie });
    expect(res.headers.get("location")).toContain("ok=1");
    expect(rt.getRuntime().deps.db.prepare("SELECT mode FROM rules").get()).toEqual({ mode: "stopped" });
  });

  it("export needs a session and returns CSV/JSON", async () => {
    expect((await exporter.GET(new Request(BASE + "/dashboard/export?format=csv"))).status).toBe(401);
    const cookie = await loginCookie();
    const csv = await exporter.GET(new Request(BASE + "/dashboard/export?format=csv&what=rules", { headers: { cookie } }));
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(await csv.text()).toContain('""mode"":""stopped""');
    const json = await exporter.GET(new Request(BASE + "/dashboard/export?format=json", { headers: { cookie } }));
    expect(Array.isArray(await json.json())).toBe(true);
  });
});
