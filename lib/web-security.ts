/**
 * CSRF protection for state-changing POST requests: the browser's Origin must be our own site.
 * (Foreign websites cannot forge the Origin header in a browser.) Additionally the approval
 * form carries the secret one-time token, which a foreign site does not know.
 */
export function isSameOriginRequest(headers: Headers, publicBaseUrl: string | undefined): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;

  const origin = headers.get("origin");
  if (!origin || origin === "null") return false;

  const allowed = new Set<string>();
  const host = headers.get("host");
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  if (publicBaseUrl) {
    try {
      allowed.add(new URL(publicBaseUrl).origin);
    } catch {
      /* ignore */
    }
  }
  return allowed.has(origin);
}

export const PAYMENT_ID_RE = /^pay_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
