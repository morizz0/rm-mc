import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { runAdminAction } from "../lib/admin";
import { LOGIN_WINDOW_MS, MAX_FAILS_GLOBAL, MAX_FAILS_PER_IP, SESSION_TTL_MS, login, logout, passwordMatches, sessionValid } from "../lib/auth";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import type { PayDeps } from "../lib/pay";
import { requestPayment } from "../lib/pay";
import { toCsv } from "../lib/report";
import { getAllowlist, getPayment, getRules } from "../lib/store";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

const PW = "correct-horse-battery";
let db: DB;
let cleanup: () => void;
const T = 2_000_000_000_000;

beforeEach(() => ({ db, cleanup } = tempDb()));
afterEach(() => cleanup());

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

describe("admin login", () => {
  it("accepts only the exact password; too-short configured passwords never match", () => {
    expect(passwordMatches(PW, PW)).toBe(true);
    expect(passwordMatches(PW + " ", PW)).toBe(false);
    expect(passwordMatches("", PW)).toBe(false);
    expect(passwordMatches(undefined, PW)).toBe(false);
    expect(passwordMatches("short", "short")).toBe(false);
    expect(passwordMatches("x", undefined)).toBe(false);
  });

  it("creates a session that expires and can be logged out", () => {
    const r = login(db, PW, "1.2.3.4", PW, T);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(sessionValid(db, r.sessionId, T + 1)).toBe(true);
    expect(sessionValid(db, r.sessionId, T + SESSION_TTL_MS + 1)).toBe(false);
    expect(sessionValid(db, "forged-session-id-forged-session-id", T)).toBe(false);
    logout(db, r.sessionId);
    expect(sessionValid(db, r.sessionId, T + 1)).toBe(false);
  });

  it("locks an IP after repeated wrong passwords — even the right one is refused then", () => {
    for (let i = 0; i < MAX_FAILS_PER_IP; i++) expect(login(db, "guess" + i, "6.6.6.6", PW, T + i).ok).toBe(false);
    const r = login(db, PW, "6.6.6.6", PW, T + 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.locked).toBe(true);
    expect(login(db, PW, "7.7.7.7", PW, T + 11).ok).toBe(true); // other IP unaffected
    expect(login(db, PW, "6.6.6.6", PW, T + LOGIN_WINDOW_MS + 100).ok).toBe(true); // window passed
  });

  it("locks globally when many IPs guess (distributed brute force)", () => {
    for (let i = 0; i < MAX_FAILS_GLOBAL; i++) login(db, "guess", `10.0.0.${i}`, PW, T + i);
    const r = login(db, PW, "8.8.8.8", PW, T + 100);
    expect(r.ok).toBe(false);
  });
});

describe("dashboard actions", () => {
  let m: MockMerchant;
  let deps: PayDeps;
  beforeEach(async () => {
    m = await startMockMerchant();
    m.routes.set("/report", { headers: [paymentRequired(offer({ amount: "500000" }))] });
    deps = { db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin], publicBaseUrl: "http://x", notify: async () => {} };
  });
  afterEach(async () => m.close());

  it("emergency stop and resume are logged with who/when/old/new", async () => {
    expect((await runAdminAction(db, deps, fd({ action: "emergency_stop" }), "admin (test)")).ok).toBe(true);
    expect(getRules(db).mode).toBe("stopped");
    const last = db.prepare("SELECT actor, old_json, new_json FROM rule_changes ORDER BY seq DESC LIMIT 1").get() as { actor: string; old_json: string; new_json: string };
    expect(last.actor).toBe("admin (test)");
    expect(JSON.parse(last.old_json).mode).toBe("autonomous");
    expect(JSON.parse(last.new_json).mode).toBe("stopped");
    await runAdminAction(db, deps, fd({ action: "resume" }), "admin (test)");
    expect(getRules(db).mode).toBe("autonomous");
  });

  it("saves valid rules and refuses invalid ones without changing anything", async () => {
    const base = { action: "update_rules", mode: "always_ask", unknownRecipient: "reject", autonomousLimit: "0.20", maxPerPayment: "1.50", dailyLimit: "4", perRecipientDailyLimit: "2" };
    expect((await runAdminAction(db, deps, fd(base), "a")).ok).toBe(true);
    expect(getRules(db)).toMatchObject({ mode: "always_ask", autonomousLimit: u("0.20"), maxPerPayment: u("1.50"), unknownRecipient: "reject" });
    for (const bad of [{ autonomousLimit: "5" }, { dailyLimit: "abc" }, { mode: "yolo" }, { maxPerPayment: "-1" }, { dailyLimit: "1e9" }]) {
      const r = await runAdminAction(db, deps, fd({ ...base, ...bad }), "a");
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(getRules(db).autonomousLimit).toBe(u("0.20"));
  });

  it("manages the allowlist with validation", async () => {
    expect((await runAdminAction(db, deps, fd({ action: "allowlist_add", address: "0x123", label: "x" }), "a")).ok).toBe(false);
    const addr = "0x1111111111111111111111111111111111111111";
    expect((await runAdminAction(db, deps, fd({ action: "allowlist_add", address: addr, label: "Shop" }), "a")).ok).toBe(true);
    expect(getAllowlist(db).map((a) => a.address)).toContain(addr);
    await runAdminAction(db, deps, fd({ action: "allowlist_remove", address: addr }), "a");
    expect(getAllowlist(db).map((a) => a.address)).not.toContain(addr);
  });

  it("on an HTTPS address the dashboard password alone cannot approve (passkey required)", async () => {
    const r = await requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    const res = await runAdminAction(db, deps, fd({ action: "approve", paymentId: r.paymentId }), "a", "https://rmmc.example");
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/set up a passkey first/);
    expect(getPayment(db, r.paymentId)?.status).toBe("pending_approval");
    const lan = await runAdminAction(db, deps, fd({ action: "approve", paymentId: r.paymentId }), "a", "http://192.168.1.50:3000");
    expect(lan.ok).toBe(false);
    expect(m.signatures).toHaveLength(0);
  });

  it("approves from the dashboard exactly once (localhost demo mode, no passkey)", async () => {
    const DEMO = "http://localhost:3000";
    const r = await requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    const first = await runAdminAction(db, deps, fd({ action: "approve", paymentId: r.paymentId }), "a", DEMO);
    expect(first.ok).toBe(true);
    expect(getPayment(db, r.paymentId)?.status).toBe("paid");
    const second = await runAdminAction(db, deps, fd({ action: "approve", paymentId: r.paymentId }), "a", DEMO);
    expect(second.ok).toBe(false);
    expect(m.signatures).toHaveLength(1);
  });

  it("declines from the dashboard", async () => {
    const r = await requestPayment(deps, { url: m.origin + "/report", agentMaxAmount: u("1"), agentReason: "x" });
    await runAdminAction(db, deps, fd({ action: "decline", paymentId: r.paymentId }), "a");
    expect(getPayment(db, r.paymentId)?.status).toBe("declined");
    expect(m.signatures).toHaveLength(0);
  });
});

describe("CSV export", () => {
  it("neutralises spreadsheet formulas and quotes everything", () => {
    const csv = toCsv([{ a: "=HYPERLINK(\"x\")", b: "+1", c: "-2", d: "@SUM", e: 'say "hi"', f: "plain" }]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(`"'+1"`);
    expect(csv).toContain(`"'-2"`);
    expect(csv).toContain(`"'@SUM"`);
    expect(csv).toContain(`"say ""hi"""`);
    expect(csv).toContain(`"plain"`);
  });
});
