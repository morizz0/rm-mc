/**
 * Helpers for editing .env WITHOUT ever showing secret values.
 */
import { randomBytes, randomInt } from "node:crypto";

/** The secrets `npm run rotate-secrets` replaces. Wallet keys are deliberately NOT in this list. */
export const ROTATED_KEYS = ["ADMIN_PASSWORD", "MCP_PATH_SECRET", "NTFY_TOPIC"] as const;
export type RotatedKey = (typeof ROTATED_KEYS)[number];

const READABLE = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o, 1/l/i — easy to type on a phone

/** e.g. "k7m2qx-..." : 4 groups of 6 = 24 characters, ~119 bits of randomness. */
export function readablePassword(): string {
  const groups: string[] = [];
  for (let g = 0; g < 4; g++) {
    let s = "";
    for (let i = 0; i < 6; i++) s += READABLE[randomInt(READABLE.length)];
    groups.push(s);
  }
  return groups.join("-");
}

export function newSecretValue(key: RotatedKey): string {
  switch (key) {
    case "ADMIN_PASSWORD": return readablePassword();
    case "MCP_PATH_SECRET": return randomBytes(24).toString("base64url");
    case "NTFY_TOPIC": return `rmmc-${randomBytes(24).toString("base64url")}`;
  }
}

/**
 * Replaces (or adds) the given keys in .env text. Returns the new text and which keys changed.
 * Other lines — including wallet keys and comments — stay exactly as they were.
 */
export function replaceEnvValues(text: string, values: Partial<Record<string, string>>): { text: string; changed: string[] } {
  const lines = text.split(/\r?\n/);
  const changed: string[] = [];
  const seen = new Set<string>();
  const out = lines.map((line) => {
    const m = /^([A-Z0-9_]+)=/.exec(line);
    if (!m || !(m[1]! in values) || seen.has(m[1]!)) return line;
    seen.add(m[1]!);
    changed.push(m[1]!);
    return `${m[1]}=${values[m[1]!]}`;
  });
  const missing = Object.keys(values).filter((k) => !seen.has(k));
  while (out.length && out[out.length - 1] === "") out.pop();
  for (const k of missing) {
    out.push(`${k}=${values[k]}`);
    changed.push(k);
  }
  return { text: out.join("\n") + "\n", changed };
}

/** Describes a value without revealing it: "set (24 characters)" / "missing". */
export function describeValue(text: string, key: string): string {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  const v = m?.[1]?.trim() ?? "";
  return v ? `set (${v.length} characters)` : "missing";
}
