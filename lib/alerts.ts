/**
 * Warning pushes to the owner's phone (A6):
 *  - when 80 % of the daily limit is used (paid + pending, rolling 24 h) — at most once per 24 h,
 *  - when the emergency stop is switched on.
 * The push says only "rm/mc: Please check the dashboard" — no amounts or details.
 * Sending is best effort: a failed push is logged, but never blocks or changes a payment.
 */
import type { DB } from "./db";
import type { AlertKind, Alerter } from "./notify";
import { DAY_MS, getRules, logEvent, spentLast24h } from "./store";

export const ALERT_THRESHOLD_PERCENT = 80n;

/** Records the alert and returns true if it should be sent now (dedup window for the 80 % alert). */
function claimAlert(db: DB, kind: AlertKind, now: number): boolean {
  return db.transaction(() => {
    if (kind === "daily_limit_80") {
      const recent = db
        .prepare("SELECT 1 FROM events WHERE type = 'alert' AND json_extract(data_json, '$.kind') = ? AND at > ? LIMIT 1")
        .get(kind, now - DAY_MS);
      if (recent) return false;
    }
    logEvent(db, null, "alert", { kind }, now);
    return true;
  }).immediate();
}

async function send(db: DB, alert: Alerter | undefined, kind: AlertKind, now: number): Promise<boolean> {
  if (!alert || !claimAlert(db, kind, now)) return false;
  try {
    await alert(kind);
    return true;
  } catch (err) {
    logEvent(db, null, "alert_failed", { kind, error: err instanceof Error ? err.message.slice(0, 200) : "unknown" }, now);
    return false;
  }
}

/** Call after a payment was reserved/paid. Sends the 80 % warning once per 24 hours. */
export async function checkDailyLimitAlert(db: DB, alert: Alerter | undefined, now = Date.now()): Promise<boolean> {
  const { dailyLimit } = getRules(db);
  const spent = spentLast24h(db, now);
  if (spent * 100n < dailyLimit * ALERT_THRESHOLD_PERCENT) return false;
  return send(db, alert, "daily_limit_80", now);
}

export function emergencyStopAlert(db: DB, alert: Alerter | undefined, now = Date.now()): Promise<boolean> {
  return send(db, alert, "emergency_stop", now);
}
