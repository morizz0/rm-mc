# Security policy

rm/mc is a **testnet-only prototype**. It has **not** been audited. Do not use it with real money.

## Reporting a vulnerability

Please report security problems **privately** — **do not open a public GitHub issue**, pull request or discussion
for a vulnerability.

- Preferred: GitHub's private reporting — on this repository, open the **Security** tab → **Report a vulnerability**.
- Or e-mail: **moritz.ksn@gmail.com** (subject: "rm/mc security").

Please include:

- what an attacker could do (impact),
- steps to reproduce (testnet only — never test against other people's systems or real funds),
- the version / commit you tested.

You will get an answer within 7 days. Please give us reasonable time to fix the problem before you publish details.
We will credit you in the changelog if you wish.

## Scope

In scope: everything in this repository — the payment flow and its single signing path, the rule engine, approvals
and passkeys, the MCP endpoint and access tokens, the dashboard, secret handling.

Known limitations are listed openly in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) (for example: the server
holds the testnet key; OAuth is not implemented yet). Reports that only restate those are welcome but not new.

## Never share secrets

Never post private keys, `.env` contents, approval links, access tokens or your MCP URL in issues — even testnet
ones. If that happened, replace the secret immediately (`npm run rotate-secrets`, new wallets via a fresh `.env`).
