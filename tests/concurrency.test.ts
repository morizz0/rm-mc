/**
 * Parallel requests must not outsmart the limits: 8 separate OS processes hammer the same
 * database at the same moment. Total requested: 8 x 12 x 0.10 = 9.60 USDC; daily limit 5.00.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { addToAllowlist, spentLast24h } from "../lib/store";
import { parseUsdc as u } from "../lib/money";
import { MERCHANT, tempDb } from "./helpers/temp-db";

const run = promisify(execFile);
let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe("concurrency", () => {
  it("parallel processes never exceed the daily limit", async () => {
    const t = tempDb();
    cleanup = t.cleanup;
    const others = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
    for (const m of others) addToAllowlist(t.db, m, "m", "test");
    const recipients = [MERCHANT, ...others];

    const startAt = Date.now() + 2500;
    const workers = Array.from({ length: 8 }, () =>
      run(process.execPath, ["--import", "tsx", "tests/helpers/reserve-worker.ts", t.path, String(startAt), "12", ...recipients]),
    );
    const results = await Promise.all(workers);
    const authorized = results.reduce((sum, r) => sum + Number(r.stdout.trim()), 0);

    expect(authorized).toBe(50); // exactly 5.00 USDC worth, not one more
    expect(spentLast24h(t.db, Date.now())).toBe(u("5.00"));
    const total = t.db.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: bigint };
    expect(Number(total.n)).toBe(96);
  }, 60_000);
});
