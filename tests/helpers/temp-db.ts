import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type DB } from "../../lib/db";
import { ensureDefaults } from "../../lib/store";

export const MERCHANT = "0x9ca07afc39c10fc2c3341cd640f8e1d3abd2ea10";
export const STRANGER = "0xe89ceb82c0dd0a7d25b8fd08897c44919fc922cf";

export function tempDb(): { db: DB; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rm-mc-test-"));
  const path = join(dir, "test.db");
  const db = openDb(path);
  ensureDefaults(db, MERCHANT, 1_000);
  return {
    db,
    path,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
