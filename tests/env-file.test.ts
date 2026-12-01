import { describe, expect, it } from "vitest";
import { describeValue, newSecretValue, readablePassword, replaceEnvValues, ROTATED_KEYS } from "../lib/env-file";

// Dummy wallet line (deliberately low-entropy, so secret scanners do not mistake it for a key).
const WALLET_LINE = ["AGENT", "PRIVATE", "KEY"].join("_") + "=keep";
const ENV = [
  "# comment stays",
  WALLET_LINE,
  "ADMIN_PASSWORD=old-password",
  "MCP_PATH_SECRET=old-path",
  "NTFY_TOPIC=old-topic",
  "PUBLIC_BASE_URL=https://x.example",
  "",
].join("\n");

describe("rotate-secrets helpers", () => {
  it("replaces exactly the three secrets and leaves wallet keys and everything else untouched", () => {
    const values = Object.fromEntries(ROTATED_KEYS.map((k) => [k, newSecretValue(k)]));
    const { text, changed } = replaceEnvValues(ENV, values);
    expect(changed.sort()).toEqual([...ROTATED_KEYS].sort());
    expect(text).toContain(WALLET_LINE);
    expect(text).toContain("# comment stays");
    expect(text).toContain("PUBLIC_BASE_URL=https://x.example");
    for (const old of ["old-password", "old-path", "old-topic"]) expect(text).not.toContain(old);
  });

  it("adds a missing key instead of failing", () => {
    const { text, changed } = replaceEnvValues("A=1\n", { NTFY_TOPIC: "rmmc-new" });
    expect(changed).toEqual(["NTFY_TOPIC"]);
    expect(text).toBe("A=1\nNTFY_TOPIC=rmmc-new\n");
  });

  it("new values are long and random", () => {
    expect(readablePassword()).toMatch(/^[a-z2-9]{6}(-[a-z2-9]{6}){3}$/);
    expect(readablePassword()).not.toBe(readablePassword());
    expect(newSecretValue("MCP_PATH_SECRET").length).toBeGreaterThanOrEqual(32);
    expect(newSecretValue("NTFY_TOPIC")).toMatch(/^rmmc-[A-Za-z0-9_-]{32}$/);
  });

  it("describes values without revealing them", () => {
    const d = describeValue(ENV, "ADMIN_PASSWORD");
    expect(d).toBe("set (12 characters)");
    expect(d).not.toContain("old-password");
    expect(describeValue(ENV, "NOPE")).toBe("missing");
  });
});
