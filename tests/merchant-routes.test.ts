import { describe, expect, it } from "vitest";
import { DEMO_ROUTES } from "../merchant-demo/routes";
import { parseUsdc } from "../lib/money";

const byPath = (p: string) => DEMO_ROUTES.find((r) => r.path === p);

describe("demo merchant price list", () => {
  it("has exactly the four demo endpoints", () => {
    expect(DEMO_ROUTES.map((r) => r.path).sort()).toEqual(["/expensive", "/foreign", "/quote", "/report"]);
  });

  it("uses the agreed prices in integer base units", () => {
    expect(byPath("/quote")?.amount).toBe(parseUsdc("0.01"));
    expect(byPath("/report")?.amount).toBe(parseUsdc("0.50"));
    expect(byPath("/expensive")?.amount).toBe(parseUsdc("3.00"));
    expect(byPath("/foreign")?.amount).toBe(parseUsdc("0.02"));
  });

  it("pays the foreign (not allowlisted) address only for /foreign", () => {
    for (const r of DEMO_ROUTES) {
      expect(r.payTo).toBe(r.path === "/foreign" ? "foreign" : "merchant");
    }
  });
});
