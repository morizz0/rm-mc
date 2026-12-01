/**
 * Read-only views for the dashboard and exports. Never contains tokens or keys.
 */
import { explorerTxUrl } from "./config";
import type { DB } from "./db";
import { formatUsdcNumber } from "./money";
import type { PaymentRow } from "./store";

export type LogRow = {
  payment_id: string;
  time: string;
  /** Name of the agent token that asked ("no token" = secret path only or command line). */
  agent: string;
  agent_reason: string;
  merchant_url: string;
  recipient: string;
  amount_usdc: string;
  decision: string;
  rule: string;
  rule_reason: string;
  status: string;
  approved_at: string;
  tx_hash: string;
  explorer_url: string;
};

const iso = (v: bigint | null | undefined) => (v === null || v === undefined ? "" : new Date(Number(v)).toISOString());

export function paymentLog(db: DB, limit = 500): LogRow[] {
  const rows = db.prepare("SELECT * FROM payments ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as PaymentRow[];
  return rows.map((p) => ({
    payment_id: p.id,
    time: iso(p.created_at),
    agent: p.agent_name ?? (p.agent_id ? "(unknown)" : "no token"),
    agent_reason: p.agent_reason,
    merchant_url: p.url,
    recipient: p.recipient,
    amount_usdc: p.amount > 0n ? formatUsdcNumber(p.amount) : "",
    decision: p.decision,
    rule: p.rule,
    rule_reason: p.rule_reason,
    status: p.status,
    approved_at: iso(p.approved_at),
    tx_hash: p.tx_hash ?? "",
    explorer_url: p.tx_hash ? explorerTxUrl(p.tx_hash) : "",
  }));
}

export type EventRow = { seq: number; time: string; payment_id: string; type: string; data: unknown };

export function eventLog(db: DB, limit = 2000): EventRow[] {
  const rows = db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT ?").all(limit) as Array<{
    seq: bigint; at: bigint; payment_id: string | null; type: string; data_json: string;
  }>;
  return rows.map((e) => ({ seq: Number(e.seq), time: iso(e.at), payment_id: e.payment_id ?? "", type: e.type, data: JSON.parse(e.data_json) }));
}

export type RuleChangeRow = { seq: number; time: string; actor: string; what: string; old: unknown; new: unknown };

export function ruleChangeLog(db: DB, limit = 500): RuleChangeRow[] {
  const rows = db.prepare("SELECT * FROM rule_changes ORDER BY seq DESC LIMIT ?").all(limit) as Array<{
    seq: bigint; at: bigint; actor: string; what: string; old_json: string; new_json: string;
  }>;
  return rows.map((r) => ({ seq: Number(r.seq), time: iso(r.at), actor: r.actor, what: r.what, old: JSON.parse(r.old_json), new: JSON.parse(r.new_json) }));
}

/** CSV with formula-injection protection (cells starting with = + - @ are prefixed with '). */
export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  const headers = Object.keys(rows[0]!);
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return [headers.map(cell).join(","), ...rows.map((r) => headers.map((h) => cell(r[h])).join(","))].join("\r\n") + "\r\n";
}
