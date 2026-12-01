/**
 * Regression test: the Referrer-Policy must keep the Origin header on same-site form POSTs
 * (otherwise the approve button is refused by the CSRF check), while never leaking to other sites.
 */
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

describe("security headers", () => {
  it("use a referrer policy that keeps Origin on same-site POSTs and never leaks cross-site", async () => {
    const rules = await nextConfig.headers!();
    const headers = Object.fromEntries(rules[0]!.headers.map((h) => [h.key.toLowerCase(), h.value]));
    expect(["same-origin", "strict-origin", "strict-origin-when-cross-origin"]).toContain(headers["referrer-policy"]);
    expect(headers["referrer-policy"]).not.toBe("no-referrer");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  });
});
