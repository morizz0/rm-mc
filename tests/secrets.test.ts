/**
 * Simple automatic check: no private key may appear in tracked/committable files,
 * and .env must be git-ignored.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PRIVATE_KEY_RE = /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/;

function committableFiles(): string[] {
  // Tracked files plus untracked files that are NOT ignored — i.e. everything `git add -A` would commit.
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  return out.split("\n").map((f) => f.trim()).filter(Boolean);
}

describe("secret hygiene", () => {
  it(".env is ignored by git", () => {
    expect(() => execFileSync("git", ["check-ignore", "-q", ".env"])).not.toThrow();
  });

  it("no private key appears in any committable file", () => {
    const offenders: string[] = [];
    for (const file of committableFiles()) {
      if (file === "package-lock.json") continue; // contains only integrity hashes (base64), checked below anyway
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (PRIVATE_KEY_RE.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("no key from .env leaks into any committable file", () => {
    let env = "";
    try {
      env = readFileSync(".env", "utf8");
    } catch {
      return; // no .env yet
    }
    const keys = [...env.matchAll(/^[A-Z_]*PRIVATE_KEY=(0x[0-9a-fA-F]{64})$/gm)].map((m) => m[1]!.toLowerCase());
    const offenders: string[] = [];
    for (const file of committableFiles()) {
      let text: string;
      try {
        text = readFileSync(file, "utf8").toLowerCase();
      } catch {
        continue;
      }
      const hexOnly = text.replace(/^0x/, "");
      if (keys.some((k) => text.includes(k) || hexOnly.includes(k.slice(2)))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
