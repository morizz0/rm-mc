import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { rulesForForm } from "@/lib/admin";
import { SESSION_COOKIE, sessionValid } from "@/lib/auth";
import { getUsdcBalance } from "@/lib/chain";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/config";
import { formatUsdc, formatUsdcNumber } from "@/lib/money";
import { approvalState, listPasskeys, passkeyContext, RESET_HINT } from "@/lib/passkey";
import { paymentLog, ruleChangeLog } from "@/lib/report";
import PasskeySetup, { DashboardApproveButtons, RemovePasskeyButton, type DashboardApproveMode } from "./PasskeySetup";
import { getRuntime } from "@/lib/runtime";
import { COUNTED_CONDITION, expireStale, getAllowlist, getRules, spentLast24h } from "@/lib/store";
import { agentOverview, pathOnlyAllowed } from "@/lib/agents";
import AgentTokenForm from "./AgentTokenForm";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const MODE_LABEL: Record<string, string> = {
  autonomous: "Autonomous up to the limit",
  always_ask: "Always ask",
  stopped: "STOPPED (emergency stop)",
};

/** Rule-change values for humans: base units -> USDC. */
function readable(v: unknown): string {
  if (!v || typeof v !== "object") return v === null ? "—" : String(v);
  return Object.entries(v as Record<string, unknown>)
    .map(([k, val]) => (/Limit$|^maxPerPayment$/.test(k) && typeof val === "string" && /^\d+$/.test(val) ? `${k}: ${formatUsdcNumber(BigInt(val))}` : `${k}: ${String(val)}`))
    .join(", ");
}

async function balanceOf(address: Address): Promise<string> {
  try {
    const v = await Promise.race([getUsdcBalance(address), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000))]);
    return formatUsdc(v);
  } catch {
    return "unavailable";
  }
}

export default async function Dashboard({ searchParams }: Props) {
  const { db, deps } = getRuntime();
  const jar = await cookies();
  if (!sessionValid(db, jar.get(SESSION_COOKIE)?.value)) redirect("/dashboard/login");

  const sp = await searchParams;
  const msg = typeof sp.msg === "string" ? sp.msg : null;
  const msgOk = sp.ok === "1";

  expireStale(db);
  const rules = getRules(db);
  const form = rulesForForm(rules);
  const allowlist = getAllowlist(db);
  const labels = new Map(allowlist.map((a) => [a.address, a.label]));
  const now = Date.now();
  const spent = spentLast24h(db, now);
  const agent = privateKeyToAccount(deps.agentPrivateKey).address;
  const balance = await balanceOf(agent);
  const log = paymentLog(db, 200);
  const pending = log.filter((p) => p.status === "pending_approval");
  const unconfirmed = log.filter((p) => p.status === "unconfirmed");
  const changes = ruleChangeLog(db, 30);
  const stopped = rules.mode === "stopped";
  const passkeys = listPasskeys(db);
  const agents = agentOverview(db, COUNTED_CONDITION, now);
  const pathOnly = pathOnlyAllowed(db);
  const pkCtx = passkeyContext(process.env.PUBLIC_BASE_URL);
  const approveState = approvalState(db, process.env.PUBLIC_BASE_URL);
  const approveMode: DashboardApproveMode =
    approveState.kind === "blocked" ? { kind: "blocked", reason: approveState.reason } : { kind: approveState.kind };
  // Passkeys exist, but none for this address: only `npm run passkey-reset` helps (never the password alone).
  const setupBlocked = passkeys.length > 0 && !(pkCtx.available && passkeys.some((k) => k.rpID === pkCtx.rpID));

  return (
    <div>
      <h1>rm/mc dashboard</h1>
      {approveState.kind === "demo" ? (
        <p className="notice">
          <strong>UNSAFE — DEMO MODE.</strong> rm/mc runs on http://localhost, so payments can be approved without a passkey.
          Use this only for a local demo. With an HTTPS address every approval needs your passkey.
        </p>
      ) : null}
      {msg ? <p className={msgOk ? "card status-ok" : "notice"}>{msg}</p> : null}

      <div className="card">
        <dl className="facts">
          <dt>Mode</dt>
          <dd className={stopped ? "status-bad" : ""}><strong>{MODE_LABEL[rules.mode]}</strong></dd>
          <dt>Spent in the last 24 hours (paid + pending)</dt>
          <dd>{formatUsdc(spent)} of {formatUsdc(rules.dailyLimit)}</dd>
          <dt>Agent wallet</dt>
          <dd>
            {balance} ·{" "}
            <a className="mono" href={explorerAddressUrl(agent)} target="_blank" rel="noopener noreferrer">{agent}</a>
          </dd>
        </dl>
        <form method="post" action="/dashboard/actions" style={{ marginTop: 16 }}>
          <input type="hidden" name="action" value={stopped ? "resume" : "emergency_stop"} />
          <button className={stopped ? "btn btn-approve" : "btn btn-decline"} type="submit">
            {stopped ? "Resume payments" : "STOP ALL PAYMENTS"}
          </button>
        </form>
      </div>

      <h2>Open approvals ({pending.length})</h2>
      {pending.length === 0 ? <p className="muted">Nothing is waiting for you.</p> : null}
      {pending.map((p) => (
        <div className="card" key={p.payment_id}>
          <p className="amount">{p.amount_usdc} USDC (testnet)</p>
          <p className="mono">{p.recipient} {labels.get(p.recipient) ? `(${labels.get(p.recipient)})` : "(NOT on allowlist)"}</p>
          <p className="mono">{p.merchant_url}</p>
          <p>{p.rule_reason}</p>
          <div className="agent-label">Agent&apos;s statement (unverified)</div>
          <div className="agent-text">{p.agent_reason || "(none)"}</div>
          <DashboardApproveButtons paymentId={p.payment_id} mode={approveMode} />
        </div>
      ))}

      <h2>Unconfirmed payments ({unconfirmed.length})</h2>
      <p className="muted">
        The merchant received a signed payment but did not confirm it. rm/mc checks the blockchain every minute: if the money
        moved, the payment becomes &quot;paid&quot;; if the authorization expired unused, it becomes &quot;failed&quot; and stops counting
        against your limits. Until then it counts.
      </p>
      {unconfirmed.length > 0 ? (
        <div className="card">
          <ul>
            {unconfirmed.map((p) => (
              <li key={p.payment_id}>
                {p.time.replace("T", " ").slice(0, 19)} · {p.amount_usdc} USDC (testnet) · <span className="mono">{p.merchant_url}</span>
              </li>
            ))}
          </ul>
          <form method="post" action="/dashboard/actions">
            <input type="hidden" name="action" value="reconcile" />
            <button className="btn btn-secondary" type="submit">Check blockchain now</button>
          </form>
        </div>
      ) : null}

      <h2>Rules</h2>
      <div className="card">
        <form method="post" action="/dashboard/actions">
          <input type="hidden" name="action" value="update_rules" />
          <label>Mode
            <select name="mode" defaultValue={form.mode}>
              <option value="autonomous">Autonomous up to the limit below</option>
              <option value="always_ask">Always ask (every payment needs my approval)</option>
              <option value="stopped">Stopped (emergency stop)</option>
            </select>
          </label>
          <label>Autonomous limit (USDC per payment, paid without asking)
            <input name="autonomousLimit" defaultValue={form.autonomousLimit} inputMode="decimal" required />
          </label>
          <label>Maximum per payment (USDC — above: always rejected)
            <input name="maxPerPayment" defaultValue={form.maxPerPayment} inputMode="decimal" required />
          </label>
          <label>Daily limit (USDC, rolling 24 hours, paid + pending)
            <input name="dailyLimit" defaultValue={form.dailyLimit} inputMode="decimal" required />
          </label>
          <label>Daily limit per recipient (USDC, rolling 24 hours)
            <input name="perRecipientDailyLimit" defaultValue={form.perRecipientDailyLimit} inputMode="decimal" required />
          </label>
          <label>Recipients not on the allowlist
            <select name="unknownRecipient" defaultValue={form.unknownRecipient}>
              <option value="approval">Ask me (never paid automatically)</option>
              <option value="reject">Reject</option>
            </select>
          </label>
          <div className="buttons"><button className="btn btn-approve" type="submit">Save rules</button></div>
        </form>
        <p className="muted">Network and currency are fixed: Base Sepolia testnet, test USDC only.</p>
      </div>

      <h2>Agents (MCP access)</h2>
      <div className="card">
        <p>
          Connections without an access token (secret path only):{" "}
          <strong className={pathOnly ? "status-bad" : "status-ok"}>{pathOnly ? "ALLOWED" : "BLOCKED"}</strong>
        </p>
        <p className="muted">
          Give every AI its own access token. Then you can see which AI asked for which payment, give each one its own daily
          limit, and lock out one AI without touching the others. Block token-less connections once all your AIs use a token.
        </p>
        <form method="post" action="/dashboard/actions">
          <input type="hidden" name="action" value="path_only" />
          <input type="hidden" name="allow" value={pathOnly ? "false" : "true"} />
          <button className="btn btn-secondary" type="submit">
            {pathOnly ? "Require an access token for every AI" : "Allow connections without a token again"}
          </button>
        </form>
        {agents.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Agent</th><th>Spent (24 h)</th><th>Own daily limit</th><th>Last used (UTC)</th><th></th></tr></thead>
              <tbody>
                {agents.map((a) => (
                  <tr key={a.id}>
                    <td>{a.name}</td>
                    <td>{formatUsdc(a.spent24h)}</td>
                    <td>
                      <form method="post" action="/dashboard/actions" style={{ display: "flex", gap: 8 }}>
                        <input type="hidden" name="action" value="agent_limit" />
                        <input type="hidden" name="agentId" value={a.id} />
                        <input name="dailyLimit" defaultValue={a.dailyLimit === null ? "" : formatUsdcNumber(a.dailyLimit)} placeholder="none" inputMode="decimal" style={{ maxWidth: 110 }} />
                        <button className="btn btn-secondary" type="submit">Save</button>
                      </form>
                    </td>
                    <td>{a.lastUsedAt ? new Date(a.lastUsedAt).toISOString().replace("T", " ").slice(0, 19) : "never"}</td>
                    <td>
                      <form method="post" action="/dashboard/actions">
                        <input type="hidden" name="action" value="agent_revoke" />
                        <input type="hidden" name="agentId" value={a.id} />
                        <button className="btn btn-decline" type="submit">Revoke</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No access tokens yet.</p>
        )}
        <AgentTokenForm mcpUrlHint="&lt;PUBLIC_BASE_URL&gt;/mcp/&lt;MCP_PATH_SECRET from .env&gt;" />
      </div>

      <h2>Passkeys</h2>
      <div className="card">
        <p>
          Approvals:{" "}
          <strong className={approveState.kind === "passkey" ? "status-ok" : "status-bad"}>
            {approveState.kind === "passkey"
              ? "SAFE — every \"Yes, pay\" needs your passkey (phone link and this dashboard)"
              : approveState.kind === "demo"
                ? "UNSAFE — DEMO ONLY: rm/mc runs on http://localhost, approvals work without a passkey"
                : "BLOCKED — only \"No\" is possible right now"}
          </strong>
        </p>
        {approveState.kind === "blocked" ? <p className="notice">{approveState.reason}</p> : null}
        <p className="muted">
          A passkey (fingerprint, Face ID or device PIN) makes a forwarded or stolen approval link — and a stolen dashboard
          password — useless for paying. Declining never needs it. Open this dashboard on the phone you approve with, at the
          address from PUBLIC_BASE_URL, and add the passkey there. Adding or removing further passkeys needs an existing one;
          if you lost your phone or the tunnel address changed, run <span className="mono">npm run passkey-reset</span> on
          this computer.
        </p>
        {passkeys.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Name</th><th>Address</th><th>Added (UTC)</th><th></th></tr></thead>
              <tbody>
                {passkeys.map((k) => (
                  <tr key={k.id}>
                    <td>{k.label}</td>
                    <td className="mono">{k.rpID}{pkCtx.available && pkCtx.rpID !== k.rpID ? " (not the current address)" : ""}</td>
                    <td>{new Date(k.createdAt).toISOString().replace("T", " ").slice(0, 19)}</td>
                    <td><RemovePasskeyButton id={k.id} enabled={pkCtx.available && pkCtx.rpID === k.rpID} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {setupBlocked ? (
          <p className="notice">{RESET_HINT}</p>
        ) : (
          <PasskeySetup available={pkCtx.available} reason={pkCtx.available ? "" : pkCtx.reason} hasPasskey={passkeys.length > 0} />
        )}
      </div>

      <h2>Allowlist</h2>
      <div className="card">
        <div className="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Address</th><th></th></tr></thead>
            <tbody>
              {allowlist.map((a) => (
                <tr key={a.address}>
                  <td>{a.label}</td>
                  <td className="mono">{a.address}</td>
                  <td>
                    <form method="post" action="/dashboard/actions">
                      <input type="hidden" name="action" value="allowlist_remove" />
                      <input type="hidden" name="address" value={a.address} />
                      <button className="btn btn-secondary" type="submit">Remove</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <form method="post" action="/dashboard/actions">
          <input type="hidden" name="action" value="allowlist_add" />
          <label>Address<input name="address" placeholder="0x…" required /></label>
          <label>Name<input name="label" maxLength={60} placeholder="e.g. Demo merchant" /></label>
          <div className="buttons"><button className="btn btn-secondary" type="submit">Add to allowlist</button></div>
        </form>
      </div>

      <h2>Payment log</h2>
      <p>
        Export: <a href="/dashboard/export?format=csv">payments CSV</a> · <a href="/dashboard/export?format=json">payments JSON</a> ·{" "}
        <a href="/dashboard/export?format=json&what=events">full event log JSON</a> · <a href="/dashboard/export?format=csv&what=rules">rule changes CSV</a>
      </p>
      <div className="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time (UTC)</th><th>Agent</th><th>Agent&apos;s reason (unverified)</th><th>Merchant URL</th><th>Recipient</th><th>Amount</th>
              <th>Decision / rule</th><th>Status</th><th>Approved</th><th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {log.map((p) => (
              <tr key={p.payment_id}>
                <td>{p.time.replace("T", " ").slice(0, 19)}</td>
                <td>{p.agent}</td>
                <td style={{ whiteSpace: "pre-wrap", maxWidth: 220 }}>{p.agent_reason}</td>
                <td className="mono">{p.merchant_url}</td>
                <td className="mono">{p.recipient ? `${p.recipient.slice(0, 10)}…${labels.get(p.recipient) ? ` (${labels.get(p.recipient)})` : ""}` : ""}</td>
                <td>{p.amount_usdc}</td>
                <td>{p.decision}<br /><span className="muted">{p.rule_reason}</span></td>
                <td>{p.status}</td>
                <td>{p.approved_at ? p.approved_at.replace("T", " ").slice(0, 19) : ""}</td>
                <td>{p.tx_hash ? <a className="mono" href={explorerTxUrl(p.tx_hash)} target="_blank" rel="noopener noreferrer">{p.tx_hash.slice(0, 12)}…</a> : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Rule changes</h2>
      <div className="card table-wrap">
        <table>
          <thead><tr><th>Time (UTC)</th><th>Who</th><th>What</th><th>Old</th><th>New</th></tr></thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.seq}>
                <td>{c.time.replace("T", " ").slice(0, 19)}</td>
                <td>{c.actor}</td>
                <td>{c.what}</td>
                <td className="mono">{readable(c.old)}</td>
                <td className="mono">{readable(c.new)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <form method="post" action="/dashboard/session">
        <input type="hidden" name="action" value="logout" />
        <button className="btn btn-secondary" type="submit">Log out</button>
      </form>
    </div>
  );
}
