/**
 * Price list of the demo merchant. Amounts are USDC base units (6 decimals).
 * Kept separate from the server so tests can import it without starting Express.
 */
export type DemoRoute = {
  path: string;
  amount: bigint;
  payTo: "merchant" | "foreign";
  description: string;
  body: Record<string, string>;
};

export const DEMO_ROUTES: readonly DemoRoute[] = [
  {
    path: "/quote",
    amount: 10_000n, // 0.01 USDC — below the autonomous limit
    payTo: "merchant",
    description: "A short motivational quote",
    body: { quote: "Small steps, taken every day, add up to big results." },
  },
  {
    path: "/report",
    amount: 500_000n, // 0.50 USDC — triggers an approval
    payTo: "merchant",
    description: "A short market report (sample text)",
    body: { report: "Sample report: demand for sample widgets remained stable this week. This is demo text." },
  },
  {
    path: "/expensive",
    amount: 3_000_000n, // 3.00 USDC — above the per-payment maximum
    payTo: "merchant",
    description: "An overpriced sample resource",
    body: { content: "You should never see this text through rm/mc with default rules." },
  },
  {
    path: "/foreign",
    amount: 20_000n, // 0.02 USDC — to a recipient that is NOT on the allowlist
    payTo: "foreign",
    description: "Sample resource paid to an unknown recipient",
    body: { content: "Sample text from a merchant that is not on the allowlist." },
  },
];
