"use client";

import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useRef, useState } from "react";

async function post(body: unknown) {
  const res = await fetch("/dashboard/passkey", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { options?: unknown; ok?: boolean; error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Confirms an owner action with an existing passkey and returns the signed answer. */
async function confirmOwner(action: string) {
  const { options } = await post({ op: "owner-options", action });
  return startAuthentication({ optionsJSON: options as never });
}

const goBack = (msg: string, ok = true) => window.location.assign(`/dashboard?ok=${ok ? 1 : 0}&msg=${encodeURIComponent(msg)}`);

/** "Add passkey" button. Once any passkey exists, adding another needs confirmation with an existing one. */
export default function PasskeySetup({ available, reason, hasPasskey }: { available: boolean; reason: string; hasPasskey: boolean }) {
  const [label, setLabel] = useState("My phone");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  if (!available) return <p className="notice">{reason}</p>;

  async function add() {
    if (!browserSupportsWebAuthn()) return setMsg("This browser does not support passkeys.");
    setBusy(true);
    setMsg(null);
    try {
      const stepUp = hasPasskey ? await confirmOwner("add-passkey") : undefined;
      const { options } = await post({ op: "options", stepUp });
      const response = await startRegistration({ optionsJSON: options as never });
      await post({ op: "verify", response, label });
      goBack("Passkey added.");
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Passkey could not be added.");
      setBusy(false);
    }
  }

  return (
    <div>
      <label>Name of this passkey
        <input value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
      </label>
      {hasPasskey ? <p className="muted">Adding another passkey first asks for one of your existing passkeys.</p> : null}
      <div className="buttons">
        <button className="btn btn-approve" type="button" onClick={add} disabled={busy}>
          {busy ? "Waiting for your device…" : "Add passkey on this device"}
        </button>
      </div>
      {msg ? <p className="notice">{msg}</p> : null}
    </div>
  );
}

/** Remove one passkey — needs confirmation with a passkey (a stolen password alone cannot remove it). */
export function RemovePasskeyButton({ id, enabled }: { id: string; enabled: boolean }) {
  const [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    try {
      const stepUp = await confirmOwner(`remove-passkey:${id}`);
      await post({ op: "remove", id, stepUp });
      goBack("Passkey removed.");
    } catch (err) {
      goBack(err instanceof Error ? err.message : "Passkey could not be removed.", false);
    }
  }
  return (
    <button className="btn btn-secondary" type="button" onClick={remove} disabled={busy || !enabled} title={enabled ? "" : "Use npm run passkey-reset on the computer"}>
      {busy ? "Confirm on your device…" : "Remove"}
    </button>
  );
}

export type DashboardApproveMode = { kind: "passkey" } | { kind: "demo" } | { kind: "blocked"; reason: string };

/** "Yes, pay" / "No" in the dashboard. "Yes, pay" needs the passkey (except localhost demo mode). */
export function DashboardApproveButtons({ paymentId, mode }: { paymentId: string; mode: DashboardApproveMode }) {
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function approve(e: React.FormEvent) {
    if (mode.kind !== "passkey") return; // demo: plain submit
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { options } = await post({ op: "approve-options", paymentId });
      const response = await startAuthentication({ optionsJSON: options as never });
      field.current!.value = JSON.stringify(response);
      form.current!.submit();
    } catch (err) {
      setError(err instanceof Error ? `Passkey not confirmed: ${err.message}` : "Passkey not confirmed.");
      setBusy(false);
    }
  }

  return (
    <>
      {mode.kind === "blocked" ? <p className="notice">{mode.reason}</p> : null}
      {error ? <p className="notice">{error}</p> : null}
      <div className="buttons" style={{ gridTemplateColumns: "1fr 1fr" }}>
        <form ref={form} method="post" action="/dashboard/actions" onSubmit={approve}>
          <input type="hidden" name="action" value="approve" />
          <input type="hidden" name="paymentId" value={paymentId} />
          <input ref={field} type="hidden" name="passkey" defaultValue="" />
          <button className="btn btn-approve" type="submit" disabled={busy || mode.kind === "blocked"}>
            {busy ? "Confirm on your device…" : "Yes, pay"}
          </button>
        </form>
        <form method="post" action="/dashboard/actions">
          <input type="hidden" name="action" value="decline" />
          <input type="hidden" name="paymentId" value={paymentId} />
          <button className="btn btn-decline" type="submit">No</button>
        </form>
      </div>
    </>
  );
}
