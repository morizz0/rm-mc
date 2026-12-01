import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "rm/mc",
  description: "Approval and policy layer for AI-agent payments (testnet only)",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="testnet-banner">TESTNET ONLY · Base Sepolia · worthless test money</div>
        <main>{children}</main>
      </body>
    </html>
  );
}
