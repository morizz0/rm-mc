/**
 * npm run merchant
 *
 * Demo merchant: a tiny Express API whose endpoints cost test USDC via x402 v2.
 * Built after the official example examples/typescript/servers/express (x402-foundation/x402).
 * Testnet only (Base Sepolia). It only RECEIVES payments — it never signs anything.
 */
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { isAddress } from "viem";
import {
  ALLOWED_NETWORK,
  DEFAULT_FACILITATOR_URL,
  USDC_ADDRESS,
  assertTestnetOnly,
  loadEnv,
} from "../lib/config";
import { formatUsdc } from "../lib/money";
import { DEMO_ROUTES } from "./routes";

loadEnv();
const network = assertTestnetOnly();

const merchant = process.env.MERCHANT_ADDRESS;
const foreign = process.env.FOREIGN_MERCHANT_ADDRESS;
if (!merchant || !isAddress(merchant) || !foreign || !isAddress(foreign)) {
  console.error("Missing MERCHANT_ADDRESS or FOREIGN_MERCHANT_ADDRESS in .env — run `npm run wallets` first.");
  process.exit(1);
}

const facilitatorUrl = process.env.FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
const port = Number(process.env.MERCHANT_PORT || 4021);

const routesConfig = Object.fromEntries(
  DEMO_ROUTES.map((route) => [
    `GET ${route.path}`,
    {
      accepts: [
        {
          scheme: "exact",
          network,
          payTo: route.payTo === "merchant" ? merchant : foreign,
          // Exact base units of Circle test USDC (EIP-3009 domain: name "USDC", version "2").
          price: { asset: USDC_ADDRESS, amount: route.amount.toString(), extra: { name: "USDC", version: "2" } },
        },
      ],
      description: route.description,
      mimeType: "application/json",
    },
  ]),
);

/**
 * Facilitator client that logs the facilitator's verdicts (reasons and transaction hashes only —
 * never signatures), so failures like "invalid_exact_evm_transaction_failed" can be diagnosed.
 */
class LoggingFacilitatorClient extends HTTPFacilitatorClient {
  override async verify(...args: Parameters<HTTPFacilitatorClient["verify"]>) {
    try {
      const r = await super.verify(...args);
      console.log(`[facilitator] verify: ${r.isValid ? "valid" : `INVALID ${r.invalidReason ?? ""} ${firstLine(r.invalidMessage)}`}`);
      return r;
    } catch (err) {
      console.log(`[facilitator] verify error: ${describe(err)}`);
      throw err;
    }
  }
  override async settle(...args: Parameters<HTTPFacilitatorClient["settle"]>) {
    try {
      const r = await super.settle(...args);
      console.log(`[facilitator] settle: ${r.success ? `ok ${r.transaction}` : `FAILED ${r.errorReason ?? ""} ${firstLine(r.errorMessage)}`}`);
      return r;
    } catch (err) {
      console.log(`[facilitator] settle error: ${describe(err)}`);
      throw err;
    }
  }
}

/** First line only: the full facilitator error repeats the whole signed authorization. */
function firstLine(text: unknown): string {
  return typeof text === "string" ? (text.split("\n")[0] ?? "").slice(0, 300) : "";
}

function describe(err: unknown): string {
  if (!(err instanceof Error)) return firstLine(String(err));
  const e = err as Error & Record<string, unknown>;
  const extra = ["statusCode", "invalidReason", "invalidMessage", "errorReason", "errorMessage"]
    .filter((k) => e[k] !== undefined)
    .map((k) => `${k}=${firstLine(String(e[k]))}`);
  return `${firstLine(e.message)}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

const app = express();
app.disable("x-powered-by");

app.use(
  paymentMiddleware(
    routesConfig,
    new x402ResourceServer(new LoggingFacilitatorClient({ url: facilitatorUrl })).register(
      ALLOWED_NETWORK,
      new ExactEvmScheme(),
    ),
  ),
);

for (const route of DEMO_ROUTES) {
  app.get(route.path, (_req, res) => {
    res.json({ merchant: "rm/mc demo merchant", ...route.body });
  });
}

app.get("/", (_req, res) => {
  res.json({
    name: "rm/mc demo merchant (testnet only)",
    endpoints: DEMO_ROUTES.map((r) => ({ path: r.path, price: formatUsdc(r.amount) })),
  });
});

app.listen(port, () => {
  console.log(`rm/mc demo merchant listening at http://localhost:${port} (network ${network})`);
  for (const r of DEMO_ROUTES) {
    console.log(`  GET ${r.path.padEnd(11)} ${formatUsdc(r.amount).padEnd(22)} -> ${r.payTo} wallet`);
  }
});
