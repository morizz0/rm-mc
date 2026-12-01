"use client";

import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { useRef, useState } from "react";

export type PasskeyMode = { kind: "none" } | { kind: "required" } | { kind: "blocked"; reason: string };

/**
 * Two big POST buttons. The first submit wins; any further click is ignored in the browser
 * (and the server only accepts the one-time token once anyway).
 * With passkey protection, "Yes, pay" first asks the device for the passkey (fingerprint / Face ID).
 */
export default function ApproveForm({ paymentId, token, passkey }: { paymentId: string; token: string; passkey: PasskeyMode }) {
  const sent = useRef(false);
  const approveForm = useRef<HTMLFormElement>(null);
  const passkeyField = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<null | "approve" | "decline" | "passkey">(null);
  const [error, setError] = useState<string | null>(null);

  const base = `/approve/${encodeURIComponent(paymentId)}`;

  const onSubmit = (action: "approve" | "decline") => (e: React.FormEvent<HTMLFormElement>) => {
    if (sent.current) {
      e.preventDefault();
      return;
    }
    if (action === "approve" && passkey.kind === "required") {
      e.preventDefault();
      void confirmWithPasskey();
      return;
    }
    sent.current = true;
    setBusy(action); // re-render happens after the browser has captured the form data
  };

  async function confirmWithPasskey() {
    if (!browserSupportsWebAuthn()) {
      setError("This browser does not support passkeys. Approve in the dashboard instead.");
      return;
    }
    setBusy("passkey");
    setError(null);
    try {
      const res = await fetch(`${base}/passkey`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ t: token }) });
      const data = (await res.json().catch(() => ({}))) as { options?: unknown; error?: string };
      if (!res.ok || !data.options) throw new Error(data.error || `HTTP ${res.status}`);
      const response = await startAuthentication({ optionsJSON: data.options as never });
      if (sent.current) return;
      sent.current = true;
      passkeyField.current!.value = JSON.stringify(response);
      setBusy("approve");
      approveForm.current!.submit(); // plain POST, does not trigger onSubmit again
    } catch (err) {
      setError(err instanceof Error ? `Passkey not confirmed: ${err.message}` : "Passkey not confirmed.");
      setBusy(null);
    }
  }

  const blocked = passkey.kind === "blocked";
  return (
    <>
      {passkey.kind === "required" ? <p className="muted">Approving needs your passkey (fingerprint, Face ID or device PIN).</p> : null}
      {passkey.kind === "none" ? <p className="notice">UNSAFE — demo mode (http://localhost): approving works without a passkey.</p> : null}
      {blocked ? <p className="notice">&quot;Yes, pay&quot; is not possible: {passkey.reason}</p> : null}
      {error ? <p className="notice">{error}</p> : null}
      <div className="buttons">
        <form ref={approveForm} method="post" action={`${base}/decide`} onSubmit={onSubmit("approve")}>
          <input type="hidden" name="t" value={token} />
          <input type="hidden" name="action" value="approve" />
          <input ref={passkeyField} type="hidden" name="passkey" defaultValue="" />
          <button className="btn btn-approve" type="submit" disabled={busy !== null || blocked}>
            {busy === "approve" ? "Paying…" : busy === "passkey" ? "Confirm on your device…" : "Yes, pay"}
          </button>
        </form>
        <form method="post" action={`${base}/decide`} onSubmit={onSubmit("decline")}>
          <input type="hidden" name="t" value={token} />
          <input type="hidden" name="action" value="decline" />
          <button className="btn btn-decline" type="submit" disabled={busy === "approve" || busy === "decline"}>
            {busy === "decline" ? "Declining…" : "No"}
          </button>
        </form>
      </div>
    </>
  );
}
