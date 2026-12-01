import { ALLOWED_NETWORK } from "@/lib/config";
import { formatUsdc } from "@/lib/money";
import { getRuntime } from "@/lib/runtime";
import { checkApprovalToken, getAllowlist } from "@/lib/store";
import { PAYMENT_ID_RE } from "@/lib/web-security";
import { approvalState } from "@/lib/passkey";
import ApproveForm, { type PasskeyMode } from "./ApproveForm";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

function minutesLeft(expiresAt: number): string {
  const min = Math.max(0, Math.ceil((expiresAt - Date.now()) / 60_000));
  return min <= 1 ? "less than 1 minute" : `${min} minutes`;
}

export default async function ApprovalPage({ params, searchParams }: Props) {
  const { id } = await params;
  const sp = await searchParams;
  const token = typeof sp.t === "string" ? sp.t : "";

  if (!PAYMENT_ID_RE.test(id)) return <Refused reason="This approval link is invalid." />;
  const { db } = getRuntime();
  const check = checkApprovalToken(db, id, token);
  if (!check.ok) return <Refused reason={check.reason} />;

  const p = check.row;
  const label = getAllowlist(db).find((a) => a.address === p.recipient)?.label;
  const expiresAt = Number(p.approval_expires_at);
  const st = approvalState(db, process.env.PUBLIC_BASE_URL);
  const passkeyMode: PasskeyMode = st.kind === "demo" ? { kind: "none" } : st.kind === "passkey" ? { kind: "required" } : { kind: "blocked", reason: st.reason };

  return (
    <div className="narrow">
      <h1>Approve this payment?</h1>

      <div className="card">
        <p className="amount">{formatUsdc(p.amount)}</p>
        <dl className="facts">
          <dt>Recipient</dt>
          <dd>
            <div className="mono">{p.recipient}</div>
            <div className={label ? "muted" : "status-bad"}>{label ? `On your allowlist: ${label}` : "NOT on your allowlist"}</div>
          </dd>
          <dt>Network</dt>
          <dd>Base Sepolia testnet ({ALLOWED_NETWORK})</dd>
          <dt>Merchant URL</dt>
          <dd className="mono">{p.url}</dd>
          <dt>Why you are asked (rule)</dt>
          <dd>{p.rule_reason}</dd>
          <dt>Expires</dt>
          <dd>
            in {minutesLeft(expiresAt)} ({new Date(expiresAt).toLocaleTimeString("en-GB")}). After that it is declined automatically.
          </dd>
        </dl>
      </div>

      <div className="card">
        <div className="agent-label">Agent&apos;s statement (unverified)</div>
        {/* Rendered as plain text by React — never as HTML. */}
        <div className="agent-text">{p.agent_reason || "(no reason given)"}</div>
        <p className="muted">This text was written by the AI agent. rm/mc has not checked it. The facts above come from the merchant&apos;s verified payment request.</p>
      </div>

      <ApproveForm paymentId={p.id} token={token} passkey={passkeyMode} />
    </div>
  );
}

function Refused({ reason }: { reason: string }) {
  return (
    <div className="narrow">
      <h1>Approval not possible</h1>
      <div className="card">
        <p className="notice">{reason}</p>
        <p className="muted">Nothing was paid. If the agent still needs this, it has to ask again.</p>
      </div>
    </div>
  );
}
