import { describe, expect, it } from "vitest";
import { ALLOWED_NETWORK, TestnetOnlyError, assertTestnetOnly } from "../lib/config";

describe("testnet-only hard lock", () => {
  it("accepts Base Sepolia", () => {
    expect(assertTestnetOnly("eip155:84532")).toBe(ALLOWED_NETWORK);
  });

  it("defaults to Base Sepolia when nothing is configured", () => {
    expect(assertTestnetOnly(undefined)).toBe(ALLOWED_NETWORK);
  });

  it("refuses Base Mainnet with a clear message", () => {
    expect(() => assertTestnetOnly("eip155:8453")).toThrow(TestnetOnlyError);
    expect(() => assertTestnetOnly("eip155:8453")).toThrow(/only runs on the Base Sepolia testnet/);
  });

  it.each(["eip155:1", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "", "base-sepolia", "eip155:84532 "])(
    "refuses other or malformed network %j",
    (network) => {
      if (network.trim() === ALLOWED_NETWORK) {
        expect(assertTestnetOnly(network)).toBe(ALLOWED_NETWORK);
      } else {
        expect(() => assertTestnetOnly(network)).toThrow(TestnetOnlyError);
      }
    },
  );
});
