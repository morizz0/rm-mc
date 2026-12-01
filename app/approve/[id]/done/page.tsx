import { explorerTxUrl } from "@/lib/config";
import { formatUsdc } from "@/lib/money";
import { getRuntime } from "@/lib/runtime";
import { expireStale, getPayment } from "@/lib/store";
import { PAYMENT_ID_RE } from "@/lib/web-security";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const TEXT: Record<string, { title: string; ok: boolean }> = {
  paid: { title: "Paid", ok: true },
  paying: { title: "Payment in progress", ok: true },
  approved: { title: "Approved, payment in progress", ok: true },
  declined: { title: "Declined — nothing was paid", ok: false },
  expired: { title: "Expired — nothing was paid", ok: false },
  rejected: { title: "Not paid", ok: false },
  failed: { title: "Payment failed — nothing was paid", ok: false },
  unconfirmed: { title: "Not confirmed by the merchant — may still be collected", ok: false },
  pending_approval: { title: "Still waiting for a decision", ok: false },
};

export default async function DonePage({ params, searchParams }: Props) {
  const { id } = await params;
  const sp = await searchParams;
  if (!PAYMENT_ID_RE.test(id)) return <div className="narrow"><h1>Not found</h1></div>;

  const { db } = getRuntime();
  expireStale(db);
  const p = getPayment(db, id);
  if (!p) return <div className="narrow"><h1>Not found</h1></div>;

  const t = TEXT[p.status] ?? { title: p.status, ok: false };
  const lastReason = (
    db.prepare("SELECT data_json FROM events WHERE payment_id = ? AND type IN ('payment_failed','payment_unconfirmed','decision','approval_attempt_refused') ORDER BY seq DESC LIMIT 1").get(id) as
      | { data_json: string }
      | undefined
  )?.data_json;
  const reason = lastReason ? (JSON.parse(lastReason) as { reason?: string }).reason : undefined;

  return (
    <div className="narrow">
      <h1 className={t.ok ? "status-ok" : "status-bad"}>{t.title}</h1>
      {sp.e === "passkey" ? (
        <p className="notice">
          The passkey confirmation failed, so nothing was approved. Go back and try again — the link stays valid until it expires.
        </p>
      ) : sp.e ? (
        <p className="notice">This link could not be used (already used, expired or invalid). Current status is shown below.</p>
      ) : null}
      <div className="card">
        <p className="amount">{formatUsdc(p.amount)}</p>
        <dl className="facts">
          <dt>Recipient</dt>
          <dd className="mono">{p.recipient}</dd>
          {p.tx_hash ? (
            <>
              <dt>Transaction</dt>
              <dd>
                <a className="mono" href={explorerTxUrl(p.tx_hash)} target="_blank" rel="noopener noreferrer">
                  {p.tx_hash}
                </a>
              </dd>
            </>
          ) : null}
          {!t.ok && reason ? (
            <>
              <dt>Reason</dt>
              <dd>{reason}</dd>
            </>
          ) : null}
        </dl>
      </div>
      <p className="muted">You can close this page. The agent will see the new status when it checks.</p>
    </div>
  );
}
