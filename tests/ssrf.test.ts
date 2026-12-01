import { describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { checkUrl, guardedLookup, isBlockedIp, safeGet, UrlNotAllowedError } from "../lib/safe-http";
import { requestPayment } from "../lib/pay";
import { parseUsdc as u } from "../lib/money";
import { startMockMerchant, paymentRequired, offer } from "./helpers/mock-merchant";
import { tempDb } from "./helpers/temp-db";

const DEMO = ["http://localhost:4021"];

describe("blocked IP ranges", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1",
    "64:ff9b::7f00:1",
  ])("blocks %s", (ip) => expect(isBlockedIp(ip)).toBe(true));

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "172.32.0.1"])("allows public %s", (ip) => expect(isBlockedIp(ip)).toBe(false));
});

describe("URL checks", () => {
  it.each([
    "http://127.0.0.1:4021/quote",
    "http://localhost:3000/dashboard",
    "http://localhost:4022/quote", // different port than the configured merchant
    "https://localhost:4021/quote", // different protocol
    "http://[::1]/",
    "http://2130706433/", // 127.0.0.1 as a number
    "http://0x7f.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/",
    "http://intranet/",
    "ftp://example.com/file",
    "file:///C:/Windows/win.ini",
    "http://user:pass@example.com/",
    "javascript:alert(1)",
    "not a url",
  ])("refuses %s", (url) => expect(() => checkUrl(url, DEMO)).toThrow(UrlNotAllowedError));

  it("allows public https URLs and exactly the configured demo merchant", () => {
    expect(checkUrl("https://example.com/quote", DEMO).trustedLocal).toBe(false);
    expect(checkUrl("http://localhost:4021/quote", DEMO).trustedLocal).toBe(true);
  });

  it("an IP-literal private URL is refused before connecting", async () => {
    await expect(safeGet("http://10.255.255.1/", { allowedLocalOrigins: DEMO, timeoutMs: 500 })).rejects.toThrow(UrlNotAllowedError);
  });

  it("the connect-time DNS guard refuses names that resolve to private addresses (DNS rebinding)", async () => {
    // "localhost" resolves to 127.0.0.1 / ::1 via the local hosts file — works offline.
    const err = await new Promise<Error | null>((resolve) =>
      guardedLookup("localhost", {}, (e) => resolve(e as Error | null)),
    );
    expect(err).toBeInstanceOf(UrlNotAllowedError);
  });
});

describe("payment flow never calls internal URLs", () => {
  it("rejects a private URL and the server receives no request", async () => {
    const m = await startMockMerchant();
    m.routes.set("/quote", { headers: [paymentRequired(offer())] });
    const { db, cleanup } = tempDb();
    try {
      // the mock runs on 127.0.0.1 but is NOT configured as the demo merchant here
      const r = await requestPayment(
        { db, agentPrivateKey: generatePrivateKey(), allowedLocalOrigins: ["http://localhost:4021"] },
        { url: `${m.origin}/quote`, agentMaxAmount: u("1"), agentReason: "ssrf" },
      );
      expect(r.status).toBe("rejected");
      expect(r.ruleReason).toContain("not allowed");
      expect(m.requests).toHaveLength(0);
    } finally {
      cleanup();
      await m.close();
    }
  });
});
