/**
 * SSRF-safe HTTP client.
 *
 * SSRF ("server-side request forgery"): an agent could hand us a URL like http://192.168.1.1/admin
 * or http://169.254.169.254/ and make OUR server call internal machines it cannot reach itself.
 * Therefore:
 *  - only http/https, no user:password in URLs, no redirects;
 *  - every resolved IP address is checked at connect time (also defeats DNS rebinding);
 *  - private, loopback, link-local, multicast, reserved ranges are blocked;
 *  - the ONLY exception is the configured local demo merchant origin (exact protocol+host+port).
 */
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { lookup as dnsLookup } from "node:dns";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["64:ff9b::", 96],
  ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** True for every address that must never be called (private, loopback, link-local, reserved …). */
export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4");
  if (family === 6) {
    const lower = ip.toLowerCase();
    // IPv4-mapped / -compatible IPv6 (::ffff:127.0.0.1 or ::ffff:7f00:1) -> check the embedded IPv4
    const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isBlockedIp(mapped[1]!);
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hexMapped) {
      const n = (parseInt(hexMapped[1]!, 16) << 16) | parseInt(hexMapped[2]!, 16);
      return isBlockedIp([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
    }
    return blocked.check(ip, "ipv6");
  }
  return true; // not an IP at all -> refuse
}

export class UrlNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UrlNotAllowedError";
  }
}

export type UrlCheck = { url: URL; trustedLocal: boolean };

/** Static URL checks. `allowedLocalOrigins` = e.g. ["http://localhost:4021"] (the demo merchant). */
export function checkUrl(raw: string, allowedLocalOrigins: readonly string[]): UrlCheck {
  if (typeof raw !== "string" || raw.length > 2048) throw new UrlNotAllowedError("URL is missing or too long.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlNotAllowedError("URL is not valid.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlNotAllowedError("Only http:// and https:// URLs are allowed.");
  }
  if (url.username || url.password) throw new UrlNotAllowedError("URLs with user name or password are not allowed.");

  const trusted = allowedLocalOrigins.some((o) => {
    try {
      return new URL(o).origin === url.origin;
    } catch {
      return false;
    }
  });
  if (trusted) return { url, trustedLocal: true };

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedIp(host)) {
    throw new UrlNotAllowedError("Calling internal or private network addresses is not allowed.");
  }
  if (!isIP(host) && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))) {
    throw new UrlNotAllowedError("Calling internal or private network addresses is not allowed.");
  }
  return { url, trustedLocal: false };
}

/** DNS lookup that refuses private addresses — runs at connect time, so DNS rebinding cannot sneak past. */
export const guardedLookup: LookupFunction =(hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null, a: string, f: number) => void)(err, "", 0);
    const list = addresses as unknown as Array<{ address: string; family: number }>;
    const bad = list.find((a) => isBlockedIp(a.address));
    if (bad || list.length === 0) {
      return (callback as (e: Error | null, a: string, f: number) => void)(
        new UrlNotAllowedError("The host resolves to an internal or private network address."), "", 0,
      );
    }
    if ((options as { all?: boolean }).all) {
      return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    }
    return (callback as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
  });
};

export type HttpResult = { status: number; headers: Record<string, string>; body: string };

export type SafeGetOptions = {
  allowedLocalOrigins: readonly string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
};

export type SafeGet = (url: string, options: SafeGetOptions) => Promise<HttpResult>;

/** GET without redirects, with timeout and body size limit, through the SSRF guard. */
export const safeGet: SafeGet = async (raw, options) => {
  const { url, trustedLocal } = checkUrl(raw, options.allowedLocalOrigins);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const mod = url.protocol === "https:" ? https : http;

  return new Promise<HttpResult>((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: "GET",
        headers: { "user-agent": "rm-mc/0.1", accept: "application/json, text/plain;q=0.9, */*;q=0.1", ...options.headers },
        ...(trustedLocal ? {} : { lookup: guardedLookup }),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new Error("Response too large."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Request timed out.")));
    req.on("error", reject);
    req.end();
  });
};
