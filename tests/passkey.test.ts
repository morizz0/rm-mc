/**
 * Passkey (WebAuthn) protection for approvals — library level, with a software passkey.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DB } from "../lib/db";
import {
  approvalOptions, approvalState, checkApprovalGate, hasAnyPasskey as passkeyRequired, listPasskeys, OWNER_ACTION_ADD, ownerActionRemove,
  ownerOptions, passkeyContext, registerPasskey, registrationOptions, removePasskey, removePasskeyConfirmed, resetAllPasskeys,
  RESET_HINT, SETUP_FIRST, verifyApprovalPasskey, type PasskeyContext,
} from "../lib/passkey";
import { softAuthenticator, type SoftAuthenticator } from "./helpers/soft-authenticator";
import { tempDb } from "./helpers/temp-db";

const ORIGIN = "https://rmmc.example";
const ctx = passkeyContext(ORIGIN) as Extract<PasskeyContext, { available: true }>;
const PAY_A = "pay_11111111-1111-4111-8111-111111111111";
const PAY_B = "pay_22222222-2222-4222-8222-222222222222";

let db: DB;
let cleanup: () => void;
let device: SoftAuthenticator;

beforeEach(() => {
  ({ db, cleanup } = tempDb());
  device = softAuthenticator();
});
afterEach(() => cleanup());

async function registerDevice(d = device) {
  const options = await registrationOptions(db, ctx);
  return registerPasskey(db, ctx, d.register(options, ORIGIN) as never, "Test phone", "admin");
}

describe("where passkeys work", () => {
  it("needs HTTPS or localhost, and never an IP address", () => {
    expect(passkeyContext("http://192.168.1.50:3000").available).toBe(false);
    expect(passkeyContext("https://192.168.1.50").available).toBe(false);
    expect(passkeyContext("http://rmmc.example").available).toBe(false);
    expect(passkeyContext("http://localhost:3000")).toEqual({ available: true, rpID: "localhost", origin: "http://localhost:3000" });
    expect(passkeyContext("https://a-b.trycloudflare.com")).toMatchObject({ available: true, rpID: "a-b.trycloudflare.com" });
  });
});

describe("registration (dashboard)", () => {
  it("stores only the public key and logs the change", async () => {
    expect(passkeyRequired(db)).toBe(false);
    expect(await registerDevice()).toEqual({ ok: true });
    expect(listPasskeys(db)).toMatchObject([{ label: "Test phone", rpID: "rmmc.example" }]);
    expect(passkeyRequired(db)).toBe(true);
    const change = db.prepare("SELECT what FROM rule_changes WHERE what = 'passkey_add'").get();
    expect(change).toBeTruthy();
  });

  it("a registration challenge works only once", async () => {
    const options = await registrationOptions(db, ctx);
    const resp = device.register(options, ORIGIN);
    expect((await registerPasskey(db, ctx, resp as never, "a", "admin")).ok).toBe(true);
    const other = softAuthenticator();
    const replay = await registerPasskey(db, ctx, other.register(options, ORIGIN) as never, "b", "admin");
    expect(replay.ok).toBe(false);
  });

  it("a registration from another website is refused", async () => {
    const options = await registrationOptions(db, ctx);
    const r = await registerPasskey(db, ctx, device.register(options, "https://evil.example") as never, "x", "admin");
    expect(r.ok).toBe(false);
    expect(passkeyRequired(db)).toBe(false);
  });

  it("removing logs the change; with no passkey left the protection is off", async () => {
    await registerDevice();
    const [k] = listPasskeys(db);
    expect(removePasskey(db, k!.id, "admin")).toBe(true);
    expect(passkeyRequired(db)).toBe(false);
    expect(db.prepare("SELECT 1 FROM rule_changes WHERE what = 'passkey_remove'").get()).toBeTruthy();
  });
});

describe("approval with passkey", () => {
  it("the right passkey confirms the right payment", async () => {
    await registerDevice();
    const options = await approvalOptions(db, ctx, PAY_A);
    const r = await verifyApprovalPasskey(db, ctx, PAY_A, device.authenticate(options, ORIGIN));
    expect(r).toEqual({ ok: true, passkeyLabel: "Test phone" });
  });

  it("a confirmation cannot be replayed", async () => {
    await registerDevice();
    const options = await approvalOptions(db, ctx, PAY_A);
    const resp = device.authenticate(options, ORIGIN);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, resp)).ok).toBe(true);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, resp)).ok).toBe(false);
  });

  it("a confirmation for payment A cannot approve payment B", async () => {
    await registerDevice();
    const options = await approvalOptions(db, ctx, PAY_A);
    expect((await verifyApprovalPasskey(db, ctx, PAY_B, device.authenticate(options, ORIGIN))).ok).toBe(false);
  });

  it("refuses: wrong website, no fingerprint/PIN (user verification), unknown passkey, made-up challenge", async () => {
    await registerDevice();
    let o = await approvalOptions(db, ctx, PAY_A);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, device.authenticate(o, "https://evil.example", { rpId: "rmmc.example" }))).ok).toBe(false);
    o = await approvalOptions(db, ctx, PAY_A);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, device.authenticate(o, ORIGIN, { userVerified: false }))).ok).toBe(false);
    o = await approvalOptions(db, ctx, PAY_A);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, softAuthenticator().authenticate(o, ORIGIN))).ok).toBe(false);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, device.authenticate({ challenge: "bWFkZS11cA" }, ORIGIN))).ok).toBe(false);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, null)).ok).toBe(false);
  });

  it("an expired challenge is refused", async () => {
    await registerDevice();
    const options = await approvalOptions(db, ctx, PAY_A, Date.now() - 10 * 60 * 1000);
    expect((await verifyApprovalPasskey(db, ctx, PAY_A, device.authenticate(options, ORIGIN))).ok).toBe(false);
  });

  it("fail-closed when passkeys exist but not for the current address", async () => {
    await registerDevice();
    expect(approvalState(db, ORIGIN)).toEqual({ kind: "passkey" });
    expect(approvalState(db, "https://new-tunnel.example")).toEqual({ kind: "blocked", reason: RESET_HINT });
    expect(approvalState(db, "http://192.168.1.50:3000").kind).toBe("blocked");
  });
});

describe("passkey is mandatory (A2)", () => {
  it("HTTPS without any passkey: only 'No' — 'Yes, pay' is blocked with a clear hint", async () => {
    expect(approvalState(db, ORIGIN)).toEqual({ kind: "blocked", reason: SETUP_FIRST });
    expect(SETUP_FIRST).toMatch(/Please set up a passkey first/);
    expect((await checkApprovalGate(db, ORIGIN, PAY_A, null)).ok).toBe(false);
  });

  it("only http://localhost is the (unsafe) demo exception; a Wi-Fi IP over http is blocked", async () => {
    expect(approvalState(db, "http://localhost:3000")).toEqual({ kind: "demo" });
    expect(approvalState(db, "http://127.0.0.1:3000")).toEqual({ kind: "demo" });
    expect((await checkApprovalGate(db, "http://localhost:3000", PAY_A, null)).ok).toBe(true);
    expect(approvalState(db, "http://192.168.1.50:3000").kind).toBe("blocked");
    expect(approvalState(db, "http://rmmc.example").kind).toBe("blocked");
  });

  it("the gate accepts only a passkey confirmation for exactly this payment", async () => {
    await registerDevice();
    expect((await checkApprovalGate(db, ORIGIN, PAY_A, "")).ok).toBe(false);
    expect((await checkApprovalGate(db, ORIGIN, PAY_A, "{not json")).ok).toBe(false);
    const o = await approvalOptions(db, ctx, PAY_A);
    expect(await checkApprovalGate(db, ORIGIN, PAY_A, JSON.stringify(device.authenticate(o, ORIGIN)))).toEqual({ ok: true, passkeyLabel: "Test phone" });
  });

  it("the FIRST passkey needs only the login; a SECOND one needs confirmation with the first", async () => {
    await registerDevice();
    await expect(registrationOptions(db, ctx)).rejects.toThrow(/existing passkey/);
    const attacker = softAuthenticator();
    // an attacker with only the dashboard password cannot produce the step-up confirmation
    const fakeStepUp = attacker.authenticate(await ownerOptions(db, ctx, OWNER_ACTION_ADD), ORIGIN);
    await expect(registrationOptions(db, ctx, fakeStepUp)).rejects.toThrow();
    // the owner confirms with the existing passkey
    const stepUp = device.authenticate(await ownerOptions(db, ctx, OWNER_ACTION_ADD), ORIGIN);
    const options = await registrationOptions(db, ctx, stepUp);
    const second = softAuthenticator();
    expect((await registerPasskey(db, ctx, second.register(options, ORIGIN) as never, "Laptop", "admin")).ok).toBe(true);
    expect(listPasskeys(db)).toHaveLength(2);
  });

  it("a step-up confirmation for one action cannot be reused for another", async () => {
    await registerDevice();
    const [k] = listPasskeys(db);
    const forAdd = device.authenticate(await ownerOptions(db, ctx, OWNER_ACTION_ADD), ORIGIN);
    expect((await removePasskeyConfirmed(db, ctx, k!.id, forAdd, "admin")).ok).toBe(false);
    const forRemove = device.authenticate(await ownerOptions(db, ctx, ownerActionRemove(k!.id)), ORIGIN);
    expect((await removePasskeyConfirmed(db, ctx, k!.id, forRemove, "admin")).ok).toBe(true);
  });

  it("with passkeys only for an old address, a new one cannot be added via the dashboard — only passkey-reset helps", async () => {
    await registerDevice();
    const newCtx = passkeyContext("https://new-tunnel.example");
    await expect(registrationOptions(db, newCtx)).rejects.toThrow(/passkey-reset/);
    expect(resetAllPasskeys(db, "owner (command line on this computer)")).toBe(1);
    expect(passkeyRequired(db)).toBe(false);
    expect(db.prepare("SELECT 1 FROM rule_changes WHERE what = 'passkey_reset'").get()).toBeTruthy();
    await expect(registrationOptions(db, newCtx)).resolves.toBeTruthy(); // first passkey again: login suffices
  });
});
