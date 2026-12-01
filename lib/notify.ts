/**
 * Push notification to the owner's phone via ntfy (https://ntfy.sh).
 *
 * Public ntfy topics can be read by anyone who knows the topic name, so the topic is a long
 * random secret from .env, and the message contains as little as possible: no amount,
 * no recipient, no agent text — just "a payment needs your approval" plus the approval link.
 */
export type ApprovalNotice = { paymentId: string; approvalUrl: string; expiresAt: number };
export type Notifier = (notice: ApprovalNotice) => Promise<void>;

export function approvalUrl(baseUrl: string, paymentId: string, token: string): string {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("PUBLIC_BASE_URL must be http(s).");
  const url = new URL(`/approve/${encodeURIComponent(paymentId)}`, base);
  url.searchParams.set("t", token);
  return url.toString();
}

/** Warning push: deliberately WITHOUT any details (no amount, no reason, no link). */
export type Alerter = (kind: AlertKind) => Promise<void>;
export type AlertKind = "daily_limit_80" | "emergency_stop";
export const ALERT_TEXT = "rm/mc: Please check the dashboard";

export function ntfyAlerter(env: NodeJS.ProcessEnv = process.env): Alerter {
  const server = (env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const topic = env.NTFY_TOPIC || "";
  const accessToken = env.NTFY_ACCESS_TOKEN || "";
  return async () => {
    if (!/^[A-Za-z0-9_-]{24,64}$/.test(topic)) throw new Error("NTFY_TOPIC is missing or too short.");
    const res = await fetch(server, {
      method: "POST",
      headers: { "content-type": "application/json", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
      body: JSON.stringify({ topic, title: "rm/mc", message: ALERT_TEXT, priority: 4, tags: ["warning"] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}.`);
  };
}

export function ntfyNotifier(env: NodeJS.ProcessEnv = process.env): Notifier {
  const server = (env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const topic = env.NTFY_TOPIC || "";
  const accessToken = env.NTFY_ACCESS_TOKEN || "";

  return async (notice) => {
    if (!/^[A-Za-z0-9_-]{24,64}$/.test(topic)) {
      throw new Error("NTFY_TOPIC is missing or too short (needs 24+ random characters). Run `npm run secrets`.");
    }
    const minutes = Math.max(1, Math.round((notice.expiresAt - Date.now()) / 60_000));
    const res = await fetch(server, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({
        topic,
        title: "rm/mc: approval needed",
        message: `An AI agent wants to make a testnet payment. Open the link to review it. Expires in ${minutes} min.`,
        priority: 4,
        tags: ["moneybag"],
        actions: [{ action: "view", label: "Review payment", url: notice.approvalUrl, clear: true }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}.`);
  };
}
