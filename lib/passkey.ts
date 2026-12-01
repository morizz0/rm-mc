/**
 * Passkey (WebAuthn) confirmation — MANDATORY for every "Yes, pay".
 *
 * Whenever rm/mc runs on an HTTPS address, approving a payment (via the phone link AND in the dashboard)
 * needs the owner's passkey (fingerprint / Face ID / device PIN). Without a registered passkey only
 * "No" is possible. Declining never needs a passkey (it cannot cost money).
 *
 * The ONLY exception is the local demo mode (PUBLIC_BASE_URL = http://localhost…), clearly marked as
 * unsafe in the dashboard. On other plain-http addresses (e.g. a Wi-Fi IP) browsers do not offer
 * passkeys at all, so approving is impossible there (fail-closed).
 *
 * Who may add or remove passkeys:
 *  - the FIRST passkey: the logged-in owner (dashboard password),
 *  - every further change: only after confirming with an existing passkey,
 *  - lost phone / new tunnel address: `npm run passkey-reset` on this computer (needs access to the PC).
 * So a stolen dashboard password alone can never add an attacker's passkey.
 */
import { randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isIP } from "node:net";
import type { DB } from "./db";

export const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const RP_NAME = "rm/mc";
const USER_NAME = "rm/mc owner";
const USER_ID = new TextEncoder().encode("rm-mc-owner");
const MAX_LABEL = 60;

export type PasskeyContext =
  | { available: true; rpID: string; origin: string }
  | { available: false; reason: string };

/** Where passkeys can work: derived from PUBLIC_BASE_URL (the address the phone uses). */
export function passkeyContext(publicBaseUrl: string | undefined): PasskeyContext {
  let url: URL;
  try {
    url = new URL(publicBaseUrl || "");
  } catch {
    return { available: false, reason: "PUBLIC_BASE_URL is not set." };
  }
  const host = url.hostname;
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    return { available: false, reason: `Passkeys do not work with an IP address (${url.origin}). Use the HTTPS tunnel address as PUBLIC_BASE_URL.` };
  }
  if (url.protocol !== "https:" && host !== "localhost") {
    return { available: false, reason: `Passkeys need an HTTPS address, but PUBLIC_BASE_URL is ${url.origin}. Use the HTTPS tunnel address.` };
  }
  return { available: true, rpID: host, origin: url.origin };
}

type PasskeyRow = { id: string; rp_id: string; public_key: Buffer; counter: bigint; transports: string; label: string; created_at: bigint };

export function listPasskeys(db: DB): Array<{ id: string; rpID: string; label: string; createdAt: number }> {
  return (db.prepare("SELECT id, rp_id, label, created_at FROM passkeys ORDER BY created_at").all() as PasskeyRow[]).map((r) => ({
    id: r.id, rpID: r.rp_id, label: r.label, createdAt: Number(r.created_at),
  }));
}

/** true if the owner has registered any passkey (for any address). */
export function hasAnyPasskey(db: DB): boolean {
  return db.prepare("SELECT 1 FROM passkeys LIMIT 1").get() !== undefined;
}

export type ApprovalMode =
  | { kind: "passkey"; ctx: Extract<PasskeyContext, { available: true }> }
  | { kind: "demo" } // http://localhost — approvals without passkey, UNSAFE, demo only
  | { kind: "impossible"; reason: string };

/** Which approval security applies, derived from PUBLIC_BASE_URL. */
export function approvalMode(publicBaseUrl: string | undefined): ApprovalMode {
  try {
    const url = new URL(publicBaseUrl || "");
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return { kind: "demo" };
  } catch {
    /* handled below */
  }
  const ctx = passkeyContext(publicBaseUrl);
  if (!ctx.available) return { kind: "impossible", reason: `Approving is not possible on this address. ${ctx.reason}` };
  return { kind: "passkey", ctx };
}

export const SETUP_FIRST = "Please set up a passkey first (dashboard → Passkeys). Until then you can only decline.";
export const RESET_HINT =
  "Your passkeys belong to a different address. On the computer running rm/mc, run `npm run passkey-reset`, then add a new passkey in the dashboard.";

export type ApprovalState =
  | { kind: "demo" }
  | { kind: "passkey" }
  | { kind: "blocked"; reason: string };

/** Can "Yes, pay" be used right now, and how? */
export function approvalState(db: DB, publicBaseUrl: string | undefined): ApprovalState {
  const mode = approvalMode(publicBaseUrl);
  if (mode.kind === "demo") return { kind: "demo" };
  if (mode.kind === "impossible") return { kind: "blocked", reason: mode.reason };
  if (passkeysFor(db, mode.ctx.rpID).length > 0) return { kind: "passkey" };
  return { kind: "blocked", reason: hasAnyPasskey(db) ? RESET_HINT : SETUP_FIRST };
}

/**
 * The gate every approval passes (phone link and dashboard). Demo mode: always ok (unsafe by design).
 * Otherwise a valid, user-verified passkey confirmation bound to THIS payment is required.
 */
export async function checkApprovalGate(
  db: DB,
  publicBaseUrl: string | undefined,
  paymentId: string,
  rawResponse: unknown,
  now = Date.now(),
): Promise<{ ok: true; passkeyLabel: string | null } | { ok: false; reason: string }> {
  const state = approvalState(db, publicBaseUrl);
  if (state.kind === "demo") return { ok: true, passkeyLabel: null };
  if (state.kind === "blocked") return { ok: false, reason: state.reason };
  let response: unknown = null;
  try {
    response = typeof rawResponse === "string" && rawResponse.length <= 16 * 1024 ? JSON.parse(rawResponse) : null;
  } catch {
    response = null;
  }
  const mode = approvalMode(publicBaseUrl) as Extract<ApprovalMode, { kind: "passkey" }>;
  return verifyApprovalPasskey(db, mode.ctx, paymentId, response, now);
}

function passkeysFor(db: DB, rpID: string): PasskeyRow[] {
  return db.prepare("SELECT * FROM passkeys WHERE rp_id = ?").all(rpID) as PasskeyRow[];
}

function transportsOf(r: PasskeyRow): string[] {
  try {
    const t = JSON.parse(r.transports);
    return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

type Purpose = "register" | "approve" | "owner";

function storeChallenge(db: DB, challenge: string, purpose: Purpose, paymentId: string | null, now: number) {
  db.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").run(now - CHALLENGE_TTL_MS);
  db.prepare("INSERT INTO webauthn_challenges (challenge, purpose, payment_id, expires_at) VALUES (?, ?, ?, ?)").run(
    challenge, purpose, paymentId, now + CHALLENGE_TTL_MS,
  );
}

/** Marks the challenge as used — only if it exists, matches, is unexpired and unused. One-time. */
function consumeChallenge(db: DB, challenge: string, purpose: Purpose, paymentId: string | null, now: number): boolean {
  const r = db
    .prepare(
      `UPDATE webauthn_challenges SET used_at = ?
       WHERE challenge = ? AND purpose = ? AND payment_id IS ? AND used_at IS NULL AND expires_at > ?`,
    )
    .run(now, challenge, purpose, paymentId, now);
  return r.changes === 1;
}

function logChange(db: DB, actor: string, what: string, oldV: unknown, newV: unknown, now: number) {
  db.prepare("INSERT INTO rule_changes (at, actor, what, old_json, new_json) VALUES (?, ?, ?, ?, ?)").run(
    now, actor, what, JSON.stringify(oldV), JSON.stringify(newV),
  );
}

// ---------- registration (dashboard only, owner logged in) ----------

/**
 * Registration options. The first passkey needs only the dashboard login; once any passkey exists,
 * `stepUp` must be a fresh confirmation with an existing passkey (owner action "add-passkey").
 */
export async function registrationOptions(db: DB, ctx: PasskeyContext, stepUp?: unknown, now = Date.now()): Promise<PublicKeyCredentialCreationOptionsJSON> {
  if (!ctx.available) throw new Error(ctx.reason);
  if (hasAnyPasskey(db)) {
    if (passkeysFor(db, ctx.rpID).length === 0) throw new Error(RESET_HINT);
    const ok = await verifyOwnerPasskey(db, ctx, OWNER_ACTION_ADD, stepUp, now);
    if (!ok.ok) throw new Error(`Adding another passkey needs confirmation with an existing passkey. ${ok.reason}`);
  }
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: ctx.rpID,
    userName: USER_NAME,
    userID: USER_ID,
    attestationType: "none",
    excludeCredentials: passkeysFor(db, ctx.rpID).map((p) => ({ id: p.id, transports: transportsOf(p) as never })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    challenge: randomBytes(32),
  });
  storeChallenge(db, options.challenge, "register", null, now);
  return options;
}

export async function registerPasskey(
  db: DB,
  ctx: PasskeyContext,
  response: RegistrationResponseJSON,
  label: string,
  actor: string,
  now = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!ctx.available) return { ok: false, reason: ctx.reason };
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: (c) => consumeChallenge(db, c, "register", null, now),
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    return { ok: false, reason: `Passkey could not be verified: ${err instanceof Error ? err.message : "unknown error"}` };
  }
  if (!verified.verified) return { ok: false, reason: "Passkey could not be verified." };
  const { credential } = verified.registrationInfo;
  const cleanLabel = label.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_LABEL) || "My passkey";
  try {
    db.transaction(() => {
      db.prepare("INSERT INTO passkeys (id, rp_id, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        credential.id, ctx.rpID, Buffer.from(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), cleanLabel, now,
      );
      logChange(db, actor, "passkey_add", null, { label: cleanLabel, address: ctx.rpID }, now);
    }).immediate();
  } catch {
    return { ok: false, reason: "This passkey is already registered." };
  }
  return { ok: true };
}

/** Dashboard removal: needs a fresh confirmation with an existing passkey (owner action "remove-passkey:<id>"). */
export async function removePasskeyConfirmed(db: DB, ctx: PasskeyContext, id: string, stepUp: unknown, actor: string, now = Date.now()) {
  const ok = await verifyOwnerPasskey(db, ctx, ownerActionRemove(id), stepUp, now);
  if (!ok.ok) return { ok: false as const, reason: `Removing a passkey needs confirmation with a passkey. ${ok.reason}` };
  return removePasskey(db, id, actor, now) ? { ok: true as const } : { ok: false as const, reason: "Unknown passkey." };
}

/** `npm run passkey-reset`: removes ALL passkeys. Only reachable from the command line on this computer. */
export function resetAllPasskeys(db: DB, actor: string, now = Date.now()): number {
  return db.transaction(() => {
    const rows = db.prepare("SELECT label, rp_id FROM passkeys").all() as Array<{ label: string; rp_id: string }>;
    db.prepare("DELETE FROM passkeys").run();
    db.prepare("DELETE FROM webauthn_challenges").run();
    if (rows.length) logChange(db, actor, "passkey_reset", rows.map((r) => ({ label: r.label, address: r.rp_id })), null, now);
    return rows.length;
  }).immediate();
}

export function removePasskey(db: DB, id: string, actor: string, now = Date.now()): boolean {
  return db.transaction(() => {
    const row = db.prepare("SELECT label, rp_id FROM passkeys WHERE id = ?").get(id) as { label: string; rp_id: string } | undefined;
    if (!row) return false;
    db.prepare("DELETE FROM passkeys WHERE id = ?").run(id);
    logChange(db, actor, "passkey_remove", { label: row.label, address: row.rp_id }, null, now);
    return true;
  }).immediate();
}

// ---------- confirming with an existing passkey (approvals and owner actions) ----------

/** Challenge bound to ONE payment (purpose "approve") or ONE owner action (purpose "owner"). */
async function assertionOptions(db: DB, ctx: PasskeyContext, purpose: "approve" | "owner", bindTo: string, now: number) {
  if (!ctx.available) throw new Error(ctx.reason);
  const keys = passkeysFor(db, ctx.rpID);
  if (keys.length === 0) throw new Error(hasAnyPasskey(db) ? RESET_HINT : SETUP_FIRST);
  const options = await generateAuthenticationOptions({
    rpID: ctx.rpID,
    allowCredentials: keys.map((p) => ({ id: p.id, transports: transportsOf(p) as never })),
    userVerification: "required",
    challenge: randomBytes(32),
  });
  storeChallenge(db, options.challenge, purpose, bindTo, now);
  return options;
}

/** Challenge for approving ONE payment. The caller must have checked the link token / session first. */
export function approvalOptions(db: DB, ctx: PasskeyContext, paymentId: string, now = Date.now()): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return assertionOptions(db, ctx, "approve", paymentId, now);
}

/** Owner actions that need a passkey confirmation (besides approvals). */
export const OWNER_ACTION_ADD = "add-passkey";
export const ownerActionRemove = (id: string) => `remove-passkey:${id}`;

export function ownerOptions(db: DB, ctx: PasskeyContext, action: string, now = Date.now()): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return assertionOptions(db, ctx, "owner", action, now);
}

export function verifyOwnerPasskey(db: DB, ctx: PasskeyContext, action: string, response: unknown, now = Date.now()) {
  return verifyAssertion(db, ctx, "owner", action, response, now);
}

/** Verifies the passkey answer for approving `paymentId`. One-time; updates the signature counter. */
export function verifyApprovalPasskey(db: DB, ctx: PasskeyContext, paymentId: string, response: unknown, now = Date.now()) {
  return verifyAssertion(db, ctx, "approve", paymentId, response, now);
}

async function verifyAssertion(
  db: DB,
  ctx: PasskeyContext,
  purpose: "approve" | "owner",
  bindTo: string,
  response: unknown,
  now: number,
): Promise<{ ok: true; passkeyLabel: string } | { ok: false; reason: string }> {
  if (!ctx.available) return { ok: false, reason: ctx.reason };
  const r = response as AuthenticationResponseJSON | null;
  if (!r || typeof r !== "object" || typeof r.id !== "string" || r.id.length > 1024) return { ok: false, reason: "Passkey confirmation is missing." };
  const key = db.prepare("SELECT * FROM passkeys WHERE id = ? AND rp_id = ?").get(r.id, ctx.rpID) as PasskeyRow | undefined;
  if (!key) return { ok: false, reason: "Unknown passkey." };
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: r,
      expectedChallenge: (c) => consumeChallenge(db, c, purpose, bindTo, now),
      expectedOrigin: ctx.origin,
      expectedRPID: ctx.rpID,
      credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: transportsOf(key) as never },
      requireUserVerification: true,
    });
  } catch (err) {
    return { ok: false, reason: `Passkey check failed: ${err instanceof Error ? err.message : "unknown error"}` };
  }
  if (!verified.verified) return { ok: false, reason: "Passkey check failed." };
  db.prepare("UPDATE passkeys SET counter = ? WHERE id = ?").run(verified.authenticationInfo.newCounter, key.id);
  return { ok: true, passkeyLabel: key.label };
}
