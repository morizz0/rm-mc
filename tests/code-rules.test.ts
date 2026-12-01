/**
 * Static code rules that must survive every refactoring.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  return out.split("\n").map((f) => f.trim()).filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f) && !f.startsWith("tests/"));
}

describe("code rules", () => {
  it('"spendControls: false" / setSpendControls(false) appears nowhere', () => {
    const offenders = sourceFiles().filter((f) => /spendControls\s*:\s*false|setSpendControls\(\s*false\s*\)|maxAmountPerPayment\s*:\s*false/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("only lib/pay.ts creates payment signatures", () => {
    const signers = sourceFiles().filter((f) => {
      const t = readFileSync(f, "utf8");
      return /createPaymentPayload|wrapFetchWithPayment|signTypedData|ExactEvmScheme\(\s*\w/.test(t) && !/merchant-demo\//.test(f);
    });
    expect(signers).toEqual(["lib/pay.ts"]);
  });

  it("installed x402 packages meet the security minimum versions", () => {
    const min: Record<string, string> = { "@x402/core": "2.27.0", "@x402/fetch": "2.23.0", "@x402/evm": "2.23.0", "@x402/express": "2.23.0", "@x402/extensions": "2.23.0" };
    const cmp = (a: string, b: string) => {
      const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
      return 0;
    };
    for (const [pkg, v] of Object.entries(min)) {
      const installed = JSON.parse(readFileSync(`node_modules/${pkg}/package.json`, "utf8")).version as string;
      expect(cmp(installed, v), `${pkg} ${installed} >= ${v}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("dependencies are pinned to exact versions", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    for (const [name, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});
