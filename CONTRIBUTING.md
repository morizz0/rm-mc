# Contributing to rm/mc

Thanks for helping! A few rules keep rm/mc safe:

1. **Testnet only.** Nothing may weaken the hard lock to Base Sepolia (`eip155:84532`) and test USDC.
2. **One signing path.** Only `payNow()` in `lib/pay.ts` may create payment signatures (a test enforces this).
3. **The agent can never change rules or approve.** Do not add MCP tools for rules, limits, allowlist, approvals,
   passkeys or tokens.
4. **No secrets in code, logs, errors or responses.** Never commit `.env`. Tests check for private keys.
5. **Dependencies:** official packages only, exact versions (`save-exact`), lockfile committed, versions at least
   14 days old (`min-release-age`). Never set `spendControls: false`.
6. **Every new rule gets a test.**

## Workflow

```
npm ci
npm run typecheck
npm test
```

All three must pass before a pull request is merged (CI runs them on every push). Keep pull requests small, describe
*why* in the description, and add an entry to `CHANGELOG.md`.

Security issues: do not open a public issue — see [SECURITY.md](SECURITY.md).

By contributing you agree that your contribution is licensed under the project's license ([LICENSE.md](LICENSE.md)).
