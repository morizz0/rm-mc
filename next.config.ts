import type { NextConfig } from "next";

// Hard lock, evaluated when the server starts: Next.js has loaded .env at this point.
const network = (process.env.X402_NETWORK ?? "eip155:84532").trim();
if (network !== "eip155:84532") {
  throw new Error(
    `rm/mc refuses to start: network "${network}" is configured, but this prototype only runs on the ` +
      `Base Sepolia testnet (eip155:84532). Real-money networks are blocked on purpose. Fix X402_NETWORK in .env.`,
  );
}

/** Request paths that contain secrets and must not appear in the request log. */
const SECRET_URL_PATTERNS = [/^\/mcp\//, /^\/approve\//, /^\/oauth\//];

function publicHost(): string[] {
  try {
    return process.env.PUBLIC_BASE_URL ? [new URL(process.env.PUBLIC_BASE_URL).hostname] : [];
  } catch {
    return [];
  }
}

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" }, // no clickjacking of the approve button
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'" },
  // The approval token must not leak via Referer to other sites. NOT "no-referrer": with that policy
  // browsers send "Origin: null" on form POSTs, which our CSRF check (correctly) refuses.
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Cache-Control", value: "no-store" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  allowedDevOrigins: publicHost(),
  serverExternalPackages: ["better-sqlite3"],
  // Never write secret URLs into the terminal log: the MCP path contains MCP_PATH_SECRET and
  // approval links carry the one-time token.
  logging: { incomingRequests: { ignore: SECRET_URL_PATTERNS } },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
