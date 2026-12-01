import { describe, expect, it } from "vitest";
import { formatUsdc, formatUsdcNumber, parseBaseUnits, parseUsdc } from "../lib/money";

describe("money helpers (integer base units only)", () => {
  it("parses human amounts into base units", () => {
    expect(parseUsdc("0.01")).toBe(10_000n);
    expect(parseUsdc("0.5")).toBe(500_000n);
    expect(parseUsdc("3")).toBe(3_000_000n);
    expect(parseUsdc("2.000001")).toBe(2_000_001n);
  });

  it.each(["", "abc", "-1", "1.1234567", "1e3", "0x10", "1,50", " . "])("rejects invalid input %j", (input) => {
    expect(() => parseUsdc(input)).toThrow();
  });

  it("parses x402 base-unit strings strictly", () => {
    expect(parseBaseUnits("10000")).toBe(10_000n);
    expect(() => parseBaseUnits(10000)).toThrow();
    expect(() => parseBaseUnits("1.5")).toThrow();
    expect(() => parseBaseUnits("-5")).toThrow();
  });

  it("formats for display", () => {
    expect(formatUsdcNumber(10_000n)).toBe("0.01");
    expect(formatUsdcNumber(500_000n)).toBe("0.50");
    expect(formatUsdcNumber(1_234_567n)).toBe("1.234567");
    expect(formatUsdc(20_000_000n)).toBe("20.00 USDC (testnet)");
  });
});
