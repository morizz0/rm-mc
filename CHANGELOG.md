# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] — 2026-12-01

First public release. **Testnet only (Base Sepolia), not audited, not for real money.**

### Added

- Policy engine: autonomous limit, maximum per payment, rolling 24-hour daily limit, per-recipient limit,
  allowlist, "always ask" mode, emergency stop. Atomic check-and-reserve (safe across processes).
- x402 v2 payments with test USDC through exactly one signing path, with spend controls and a last-moment check.
- MCP server with four tools (`request_payment`, `get_payment_status`, `get_balance`, `list_spending`), JSON-only
  responses (works through tunnels), no rule-changing tools.
- Per-agent access tokens (hash only, revocable), agent shown in the log, optional per-agent daily limit.
- Phone approvals via ntfy push and one-time links; **passkey (WebAuthn) required for every approval** on HTTPS,
  step-up for adding/removing passkeys, `passkey-reset` emergency command.
- Password-protected dashboard: rules, allowlist, approvals, agents, passkeys, logs, CSV/JSON export.
- Automatic on-chain reconciliation of unconfirmed payments.
- Warning push at 80 % of the daily limit and on emergency stop (no details).
- Commands: `rotate-secrets`, `connect-claude-code`, `reconcile`, `e2e`, and more.
- Security: SSRF guard, CSRF checks, strict headers, login lockout (`TRUST_PROXY`), append-only logs, secret URLs
  hidden from the request log.
