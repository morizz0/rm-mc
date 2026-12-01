/**
 * Dashboard login: one admin password from .env, server-side sessions, brute-force protection.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DB } from "./db";

export const SESSION_COOKIE = "rmmc_session";
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_FAILS_PER_IP = 5;
export const MAX_FAILS_GLOBAL = 20;
export const MIN_PASSWORD_LENGTH = 12;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time comparison (hashes first, so different lengths leak nothing). */
export function passwordMatches(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== "string" || !expected || expected.length < MIN_PASSWORD_LENGTH) return false;
  return timingSafeEqual(sha(given), sha(expected));
}

export type LoginResult =
  | { ok: true; sessionId: string; expiresAt: number }
  | { ok: false; reason: string; locked: boolean };

export function loginLocked(db: DB, ip: string, now = Date.now()): string | null {
  const since = now - LOGIN_WINDOW_MS;
  const perIp = db.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ok = 0 AND ip = ? AND at > ?").get(ip, since) as { n: bigint };
  if (Number(perIp.n) >= MAX_FAILS_PER_IP) return "Too many failed attempts. Wait 15 minutes and try again.";
  const global = db.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ok = 0 AND at > ?").get(since) as { n: bigint };
  if (Number(global.n) >= MAX_FAILS_GLOBAL) return "Login is temporarily locked because of many failed attempts. Wait 15 minutes.";
  return null;
}

export function login(db: DB, password: unknown, ip: string, expected: string | undefined, now = Date.now()): LoginResult {
  return db.transaction((): LoginResult => {
    const locked = loginLocked(db, ip, now);
    if (locked) return { ok: false, reason: locked, locked: true };
    const ok = passwordMatches(password, expected);
    db.prepare("INSERT INTO login_attempts (at, ip, ok) VALUES (?, ?, ?)").run(now, ip.slice(0, 64), ok ? 1 : 0);
    if (!ok) return { ok: false, reason: "Wrong password.", locked: false };
    const sessionId = randomBytes(32).toString("base64url");
    const expiresAt = now + SESSION_TTL_MS;
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    db.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)").run(sha(sessionId).toString("hex"), now, expiresAt);
    return { ok: true, sessionId, expiresAt };
  }).immediate();
}

export function sessionValid(db: DB, sessionId: string | undefined, now = Date.now()): boolean {
  if (!sessionId || sessionId.length < 20 || sessionId.length > 100) return false;
  const row = db.prepare("SELECT expires_at FROM sessions WHERE id_hash = ?").get(sha(sessionId).toString("hex")) as
    | { expires_at: bigint }
    | undefined;
  return !!row && Number(row.expires_at) > now;
}

export function logout(db: DB, sessionId: string | undefined): void {
  if (sessionId) db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(sha(sessionId).toString("hex"));
}

export function sessionCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function readCookie(header: string | null, name = SESSION_COOKIE): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/**
 * Who is this client (for the per-address login lockout)?
 *
 * Headers like CF-Connecting-IP / X-Forwarded-For can be typed in by anyone who reaches rm/mc
 * directly, so they are trusted ONLY when TRUST_PROXY=true in .env (set it when rm/mc runs behind
 * a proxy/tunnel that sets them, e.g. Cloudflare). Otherwise every client counts as "direct":
 * a fake header can then neither dodge the lockout nor lock out somebody else's "address".
 */
export function clientIp(headers: Headers, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TRUST_PROXY !== "true") return "direct";
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf.slice(0, 64);
  // The LAST entry was added by our own proxy; earlier entries may come from the client.
  const xff = headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean).at(-1);
  if (xff) return xff.slice(0, 64);
  return headers.get("x-real-ip")?.trim().slice(0, 64) || "proxy-unknown";
}
