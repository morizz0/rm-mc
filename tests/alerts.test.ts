/** A6: warning pushes at 80 % of the daily limit and on emergency stop — without any details. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { runAdminAction } from "../lib/admin";
import type { DB } from "../lib/db";
import { parseUsdc as u } from "../lib/money";
import { ALERT_TEXT, ntfyAlerter, type AlertKind } from "../lib/notify";
import { requestPayment, type PayDeps } from "../lib/pay";
import { getRules, updateRules } from "../lib/store";
import { offer, paymentRequired, startMockMerchant, type MockMerchant } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

let db: DB;
let cleanup: () => void;
let m: MockMerchant;
let deps: PayDeps;
let alerts: AlertKind[];

beforeEach(async () => {
  ({ db, cleanup } = tempDb());
  m = await startMockMerchant();
  alerts = [];
  // 0.10 per payment, autonomous limit raised so everything is paid automatically
  m.routes.set("/item", { headers: [paymentRequired(offer({ amount: "100000" }))] });
  updateRules(db, { ...getRules(db), autonomousLimit: u("0.10"), dailyLimit: u("1.00"), maxPerPayment: u("1.00"), perRecipientDailyLimit: u("1.00") }, "test");
  deps = {
    db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: [m.origin], publicBaseUrl: "http://x", notify: async () => {},
    alert: async (k) => void alerts.push(k),
  };
});
afterEach(async () => {
  await m.close();
  cleanup();
});

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

describe("warning pushes", () => {
  it("80 % of the daily limit: exactly one push, not before, not repeated", async () => {
    for (let i = 0; i < 7; i++) await requestPayment(deps, { url: m.origin + "/item", agentMaxAmount: u("1"), agentReason: "x" });
    expect(alerts).toEqual([]); // 0.70 of 1.00
    await requestPayment(deps, { url: m.origin + "/item", agentMaxAmount: u("1"), agentReason: "x" }); // 0.80
    expect(alerts).toEqual(["daily_limit_80"]);
    await requestPayment(deps, { url: m.origin + "/item", agentMaxAmount: u("1"), agentReason: "x" }); // 0.90
    expect(alerts).toEqual(["daily_limit_80"]);
  });

  it("emergency stop sends a push (button and rules form)", async () => {
    await runAdminAction(db, deps, fd({ action: "emergency_stop" }), "admin");
    expect(alerts).toEqual(["emergency_stop"]);
  });

  it("a failing push never blocks a payment and is logged", async () => {
    deps.alert = async () => {
      throw new Error("ntfy down");
    };
    for (let i = 0; i < 8; i++) {
      const r = await requestPayment(deps, { url: m.origin + "/item", agentMaxAmount: u("1"), agentReason: "x" });
      expect(r.status).toBe("paid");
    }
    expect(db.prepare("SELECT 1 FROM events WHERE type = 'alert_failed'").get()).toBeTruthy();
  });

  it("the push text contains no amounts, no link, no details", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      sent.push(init.body);
      return new Response("{}", { status: 200 });
    });
    try {
      await ntfyAlerter({ NTFY_TOPIC: "rmmc-abcdefghijklmnopqrstuvwxyz" } as unknown as NodeJS.ProcessEnv)("daily_limit_80");
    } finally {
      vi.unstubAllGlobals();
    }
    const body = JSON.parse(sent[0]!);
    expect(body.message).toBe(ALERT_TEXT);
    expect(body.message).toBe("rm/mc: Please check the dashboard");
    expect(body.actions).toBeUndefined();
    expect(sent[0]).not.toMatch(/USDC|\d+\.\d+|http/);
  });
});
