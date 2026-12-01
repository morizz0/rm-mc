/**
 * Offline fake x402 merchant for tests. Answers 402 with a programmable PAYMENT-REQUIRED header,
 * accepts any PAYMENT-SIGNATURE and answers 200 + PAYMENT-RESPONSE (no blockchain involved).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { USDC_ADDRESS } from "../../lib/config";

export const FAKE_TX = "0x" + "ab".repeat(32);

export type Offer = Record<string, unknown>;

export function offer(over: Offer = {}): Offer {
  return {
    scheme: "exact",
    network: "eip155:84532",
    amount: "10000",
    asset: USDC_ADDRESS,
    payTo: "0x9Ca07AFc39c10FC2C3341Cd640f8E1D3abD2Ea10",
    maxTimeoutSeconds: 300,
    extra: { name: "USDC", version: "2" },
    ...over,
  };
}

export function encode(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

export type Route = {
  /** Value of the PAYMENT-REQUIRED header, per call number (0 = first unpaid call). Last entry repeats. */
  headers: Array<string | null>;
  status?: number;
  /** Simulate a merchant that takes the signature but reports a failure. */
  rejectPaid?: boolean;
};

export type MockMerchant = {
  origin: string;
  routes: Map<string, Route>;
  signatures: Array<{ path: string; header: string }>;
  requests: string[];
  close: () => Promise<void>;
};

export function paymentRequired(...offers: Offer[]): string {
  return encode({ x402Version: 2, error: "Payment required", resource: { url: "http://x/" }, accepts: offers });
}

export async function startMockMerchant(): Promise<MockMerchant> {
  const routes = new Map<string, Route>();
  const signatures: MockMerchant["signatures"] = [];
  const requests: string[] = [];
  const unpaidCalls = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    requests.push(path);
    const route = routes.get(path);
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const sig = req.headers["payment-signature"];
    if (typeof sig === "string") {
      signatures.push({ path, header: sig });
      if (route.rejectPaid) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"error":"something went wrong"}');
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "payment-response": encode({ success: true, transaction: FAKE_TX, network: "eip155:84532", payer: "0x0" }),
      });
      res.end(JSON.stringify({ data: `paid content of ${path}` }));
      return;
    }
    const n = unpaidCalls.get(path) ?? 0;
    unpaidCalls.set(path, n + 1);
    const header = route.headers[Math.min(n, route.headers.length - 1)];
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (header) headers["payment-required"] = header;
    res.writeHead(route.status ?? 402, headers);
    res.end("{}");
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    routes,
    signatures,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
