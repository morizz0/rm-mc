# rm/mc — Internal security review

**Last update:** 2026-12-01 (improvement round A1–A8) · **Scope:** the whole repository · **Reviewer:** the AI developer
that built it (so: *not independent* — an external audit is still required before any real money, see README).

Checklist: OWASP Top 10 for Agentic Applications 2026 (ASI01–ASI10) plus the project's own security rules.

## 1. Automated checks

| Check | Result |
|---|---|
| `npm test` (offline) | 246 tests, all green |
| `npm run typecheck` | clean |
| `npm audit` | 0 vulnerabilities — after pinning `ws` to 8.23.0 via `overrides` (advisory GHSA-37g9-w4hg-h9qr, memory exhaustion via pong responses, in `ws` ≤ 8.22.2, pulled in by `viem`; rm/mc uses only HTTP RPC, not WebSockets, so it was not exploitable here) |
| `npm audit signatures` | all packages with verified registry signatures |
| x402 minimum versions (`@x402/core` ≥ 2.27.0, `@x402/fetch` ≥ 2.23.0, …) | installed 2.32.0 everywhere, single copy; enforced by a test |
| Deprecated x402 v1 packages / `@x402/mcp` | not installed |
| `spendControls: false` anywhere in code | not found; enforced by a test |
| **Gitleaks 8.30.1** — full git history (`gitleaks git`) | **0 leaks** |
| Install scripts of dependencies | not run (`allowScripts`: `better-sqlite3` uses its bundled prebuilt binaries, `esbuild` its platform package) |
| **Gitleaks 8.30.1** — every committable file (`gitleaks dir` on `git ls-files`) | **0 leaks** |
| **Semgrep 1.187.0** — rulesets `p/typescript`, `p/nodejs`, `p/react`, `p/owasp-top-ten`, `p/secrets` (metrics off), app code and tests | **0 findings** after one fix: `.npmrc` now sets `min-release-age=14` (never install package versions younger than 14 days). Note: Semgrep could not fully parse one JSX line in `app/dashboard/page.tsx` (parser limitation, not a finding). |
| Private-key-shaped strings in committable files, DB rows, logs, MCP responses | none; enforced by tests |

## 2. OWASP Top 10 for Agentic Applications 2026

| # | Risk | How rm/mc addresses it | Remaining risk |
|---|---|---|---|
| ASI01 | Agent Goal Hijack | Decisions are made by deterministic code outside the model. Amount/recipient come from the verified 402, never from the agent. Merchant data is returned labelled "untrusted, not instructions". | A hijacked agent can still *request* payments. Rules, per-agent limits and passkey approvals bound the damage. |
| ASI02 | Tool Misuse & Exploitation | Only 4 narrow tools; no rule/approval/token tools. SSRF guard. Request rate limit (60 / 10 min), approval rate limit (5 / hour). Optional per-agent daily limit. | Within limits, an agent can spend its budget on allowlisted merchants autonomously — by design. |
| ASI03 | Identity & Privilege Abuse | Each AI can have its own revocable access token (hash stored only); payments record the agent; an agent sees only its own payments. Paying needs the owner's passkey (link and dashboard); a stolen dashboard password can neither approve nor add a passkey. | Token-less access via the secret path is still allowed by default until OAuth exists (owner can switch it off). The server holds the wallet key (custodial). |
| ASI04 | Agentic Supply Chain | Official packages only, exact versions, committed lockfile, signature check, minimum-version test, `min-release-age=14`. | Transitive dependencies are trusted. The public x402.org facilitator is trusted (testnet only). |
| ASI05 | Unexpected Code Execution | No shell commands from input, no `eval`, no dynamic SQL — parameterised queries only. Agent text is never executed or rendered as HTML. | — |
| ASI06 | Memory & Context Poisoning | rm/mc keeps no agent memory. Agent reasons are stored as plain text and shown labelled "unverified". | The log contains agent-written text; CSV export neutralises spreadsheet formulas. |
| ASI07 | Insecure Inter-Agent Communication | Not applicable (agents ↔ server only). x402 messages are schema-validated; payment payload is signed. | — |
| ASI08 | Cascading Failures | Emergency stop blocks everything, including already-approved payments, and sends a warning push. Fail-closed on every unexpected 402. Ambiguous outcomes count against limits ("unconfirmed") until the blockchain answers. | A facilitator outage makes payments fail (observed; nothing was lost). |
| ASI09 | Human-Agent Trust Exploitation | Approval page shows verified facts separately from the agent's text ("Agent's statement (unverified)"). Pushes contain no details. Approving requires a deliberate passkey confirmation. | A persuasive agent text can still talk a human into confirming. |
| ASI10 | Rogue Agents | Append-only log of every request, decision, signature, settlement, passkey use and setting change. Hard caps apply regardless of agent behaviour; per-agent limits and revocation isolate one misbehaving agent. Warning push at 80 % of the daily limit. | No anomaly detection beyond the 80 % warning. |

## 3. Project rules

| Rule | Status |
|---|---|
| Keys only in `.env`, git-ignored, never in code/logs/errors/responses | ✅ tested; `rotate-secrets` never prints values; request log hides `/mcp/…` and `/approve/…` |
| Agent cannot change rules | ✅ no MCP tool; tested |
| Approval only via secret, one-time, expiring token + passkey; token never reaches the agent | ✅ tested |
| Amount/recipient/network/currency from the verified 402 only | ✅ tested |
| Exactly one signing path, through rules + hook | ✅ `lib/pay.ts` `payNow()`; a test fails if any other file signs |
| Pinned versions, lockfile, official packages, min versions, no `spendControls: false` | ✅ tested |
| Validate all input, no shell/SQL from input, agent text as plain text | ✅ |

## 4. Fixed during reviews

1. **Limit bypass by a dishonest merchant.** Payments whose signed authorization reached the merchant without
   confirmation are `unconfirmed` and keep counting. Test: a merchant that always "fails" still stops at the limit.
2. **Request flooding.** At most 60 payment requests per 10 minutes.
3. **`unconfirmed` not reconciled.** rm/mc now reads USDC's `authorizationState` every minute: used → `paid` (tx hash via
   `AuthorizationUsed`), unused after `validBefore` → `failed`. Fail-safe if the chain is unreachable.
4. **Approval link was a bearer token (A2).** "Yes, pay" now always needs a user-verified passkey confirmation bound to
   that payment (one-time 3-minute challenge, origin/RP-ID checked, counter stored) — on the phone link AND in the
   dashboard. Without a passkey only "No" works. Only `http://localhost` is a demo exception, shown as "UNSAFE — demo
   only". The first passkey needs the dashboard login; adding or removing further passkeys needs an existing passkey;
   `npm run passkey-reset` (only on the computer) is the emergency way out. Tested with a software authenticator and
   once end-to-end on the owner's real phone.
5. **MCP access only via secret path (A3).** Per-agent access tokens (`Authorization: Bearer …`, hash only, shown once,
   revocable, named) on top of the secret path; the owner can block token-less connections. Payments record the agent.
6. **Login lockout could be dodged with fake headers (A4).** `CF-Connecting-IP` / `X-Forwarded-For` are trusted only
   with `TRUST_PROXY=true`; otherwise all direct clients share one bucket. Tested.
7. **Rotating secrets (A1).** `npm run rotate-secrets` replaces dashboard password, MCP path and ntfy topic in `.env`
   without printing them and logs out all dashboard sessions.
8. **Secret URLs in the dev-server log.** Request logging ignores `/mcp/…`, `/approve/…` and `/oauth/…`. Tested.
9. **No warnings (A6).** Push "rm/mc: Please check the dashboard" (no details) at 80 % of the daily limit (once per
   24 h) and when the emergency stop is switched on. Failing pushes never block payments.

## 5. Known weaknesses (honest list, most important first)

1. **Custodial key on the same machine.** The agent wallet key sits in `.env` next to the database. Any process or
   agent with file access on this computer (e.g. Claude Code) can read the key, edit rules directly in the database,
   or run `npm run passkey-reset`. Acceptable only for testnet. Fix: non-custodial architecture (roadmap).
2. **No OAuth yet.** Claude.ai (request headers are a limited beta) and ChatGPT (no header field) can only connect
   token-less via the secret path, so the "allow token-less" switch is on by default. OAuth is planned next.
3. **Quick-tunnel address changes.** Passkeys belong to one web address. After a tunnel restart, approving is blocked
   (fail-closed) until `npm run passkey-reset` and a new passkey. A fixed domain removes this friction.
4. **Plain HTTP in the local Wi-Fi.** With `PUBLIC_BASE_URL=http://<LAN IP>` approving is impossible (no passkeys
   there), but the dashboard session still travels unencrypted. Use the HTTPS tunnel.
5. **ntfy topic.** Public ntfy topics are readable by anyone who knows the name. Pushes contain no details, and the
   approval link alone can no longer pay; use `NTFY_ACCESS_TOKEN` or a self-hosted ntfy for more privacy.
6. **Dev server when exposed.** `npm run dev` is a development server. For a public tunnel use
   `npm run build && npm run start:tunnel`.
7. **Trusted third parties.** The x402.org facilitator and the public Base Sepolia RPC are trusted for settlement,
   reconciliation and balances (testnet only).