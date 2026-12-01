/** Login lockout cannot be dodged with fake forwarding headers unless TRUST_PROXY=true. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientIp, login, MAX_FAILS_PER_IP } from "../lib/auth";
import type { DB } from "../lib/db";
import { tempDb } from "./helpers/temp-db";

const env = (trust?: string) => ({ ...(trust ? { TRUST_PROXY: trust } : {}) }) as unknown as NodeJS.ProcessEnv;
const h = (o: Record<string, string>) => new Headers(o);

let db: DB;
let cleanup: () => void;
beforeEach(() => ({ db, cleanup } = tempDb()));
afterEach(() => cleanup());

describe("TRUST_PROXY", () => {
  it("default (not set): forwarding headers are ignored", () => {
    expect(clientIp(h({ "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": "5.6.7.8" }), env())).toBe("direct");
    expect(clientIp(h({ "x-forwarded-for": "1.2.3.4" }), env("false"))).toBe("direct");
    expect(clientIp(h({ "x-forwarded-for": "1.2.3.4" }), env("yes"))).toBe("direct"); // only exactly "true"
  });

  it("TRUST_PROXY=true: Cloudflare's header first, else the proxy's own (last) X-Forwarded-For entry", () => {
    expect(clientIp(h({ "cf-connecting-ip": "5.6.7.8", "x-forwarded-for": "1.2.3.4" }), env("true"))).toBe("5.6.7.8");
    expect(clientIp(h({ "x-forwarded-for": "6.6.6.6, 9.9.9.9" }), env("true"))).toBe("9.9.9.9");
  });

  it("an attacker changing X-Forwarded-For on every try is still locked out (proxy not trusted)", () => {
    const pw = "the-real-password-123";
    for (let i = 0; i < MAX_FAILS_PER_IP; i++) {
      const ip = clientIp(h({ "x-forwarded-for": `10.0.0.${i}` }), env());
      expect(login(db, "wrong", ip, pw).ok).toBe(false);
    }
    const next = login(db, pw, clientIp(h({ "x-forwarded-for": "10.0.0.99" }), env()), pw);
    expect(next).toMatchObject({ ok: false, locked: true });
  });
});
