# Known issues

## Demo payments fail at the public test facilitator (December 2026)

**Status:** open — outside rm/mc's control.

### What you see

A payment that rm/mc allows (or that you approved) ends as `unconfirmed`, and a few minutes later as `failed`.
The reason shown is similar to:

```
The merchant did not confirm the payment (HTTP 402, invalid_exact_evm_transaction_failed).
```

The demo merchant's terminal shows the facilitator's answer, for example:

```
[facilitator] verify: valid
[facilitator] settle: FAILED invalid_exact_evm_transaction_failed The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account.
```

(or `… The contract function "transferWithAuthorization" reverted.`)

### Why it happens

With x402, the payer (rm/mc) only *signs* a payment authorization. A **facilitator** then submits it to the blockchain
and pays the small network fee (gas) from its own wallet. The demo merchant uses the free public test facilitator
`https://x402.org/facilitator`.

That facilitator's gas wallet has repeatedly run out of test ETH. The facilitator still confirms that rm/mc's
signature is correct (`verify: valid`), but it cannot pay the fee to execute the transfer, so settlement fails.

### Is my money / test money safe?

Yes. No USDC moves when settlement fails. rm/mc treats the payment as `unconfirmed` (it keeps counting against your
limits, in case it is collected later), checks the blockchain every minute, and marks it `failed` once the signed
authorization has expired unused. From then on it no longer counts. You can check right away with
`npm run reconcile` or **Check blockchain now** in the dashboard.

### What you can do

1. **Retry later** — the facilitator's operators refill the wallet from time to time.
2. **Use another testnet facilitator** for the demo merchant: set `FACILITATOR_URL=<facilitator URL>` in `.env` and
   restart `npm run merchant`. This only affects the demo merchant; rm/mc's rules, approvals and signing stay the same.
3. **Run your own facilitator** with your own test-ETH wallet (planned as an optional demo component).

Everything except the final settlement step — rules, limits, approvals with passkey, the MCP tools, rejection of
expensive or unknown payments, reconciliation — can be tried while this issue is open.
