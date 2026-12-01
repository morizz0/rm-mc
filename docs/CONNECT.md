# Connecting an AI to rm/mc

Checked against the official documentation on 2026-12-01. Menus change — if a label below looks different,
look for the closest equivalent.

Your MCP endpoint is always:

```
<base address>/mcp/<MCP_PATH_SECRET>
```

`MCP_PATH_SECRET` is in your `.env`. Treat the full URL like a password.

Before you start, have the demo merchant running (`npm run merchant`). The AI never calls the merchant itself —
rm/mc does — so the merchant URL in your prompts stays `http://localhost:4021/...` even when the AI runs in the cloud.

---

## 1. Local test with the MCP Inspector

The Inspector is the official MCP test tool. It runs on your computer and talks to rm/mc like an AI would.

1. Start rm/mc: `npm run dev` (terminal 2).
2. In terminal 3:
   ```
   npx @modelcontextprotocol/inspector
   ```
   The current Inspector needs Node.js **24.22.1 or newer** (or 22.23.4+ / 26.12.1+). If it refuses to start,
   update Node.js from https://nodejs.org (LTS) and try again.
3. The Inspector opens in your browser (http://localhost:6274).
4. Choose the transport **Streamable HTTP** (wording may differ slightly) and enter
   `http://localhost:3000/mcp/<MCP_PATH_SECRET>`. Click **Connect**.
5. Open **Tools** → you should see exactly `request_payment`, `get_payment_status`, `get_balance`, `list_spending`.
6. Run `get_balance` → shows your test USDC.
7. Run `request_payment` with `url = http://localhost:4021/quote`, `max_amount_usdc = 0.05`, `reason = test` → `paid`.

## 2. Claude Code on this computer

```
npm run connect-claude-code
```

This creates an access token named "Claude Code" and registers rm/mc with it, without showing the token or the
secret path. (Manual alternative: `claude mcp add --transport http rm-mc http://localhost:3000/mcp/<MCP_PATH_SECRET>
--header "Authorization: Bearer <token from the dashboard>"`.)

- Check: `claude mcp list`, or `/mcp` inside a Claude Code session.
- Remove: `claude mcp remove rm-mc`.
- By default the server is only added for the current project folder (`--scope local`).

> **Caution:** Claude Code can read and write files on this computer — including rm/mc's `.env` and database.
> For this prototype that is accepted; it is exactly the weakness the README describes.

## 3. A public HTTPS address (needed for Claude.ai and ChatGPT)

Claude.ai and ChatGPT connect **from their cloud**. They cannot reach `localhost`. The simplest free way is a
**Cloudflare Quick Tunnel** — no account, no domain. Limits: for testing only, no uptime guarantee, max 200
simultaneous requests, and **a new random address every time you start it**.

### Install cloudflared (once)

Windows: open https://developers.cloudflare.com/tunnel/downloads/ and download the **Windows 64-bit `.msi`**
(file `cloudflared-windows-amd64.msi`, from Cloudflare's official GitHub releases). Install it, then open a **new**
terminal and check: `cloudflared --version`.

### Start everything for a public demo

1. Terminal 1: `npm run merchant`
2. Terminal 2 — the tunnel:
   ```
   cloudflared tunnel --url http://localhost:3000
   ```
   After a few seconds it prints an address like `https://some-random-words.trycloudflare.com`. Copy it.
3. Open `.env` and set
   ```
   PUBLIC_BASE_URL=https://some-random-words.trycloudflare.com
   ```
   (Approval links on your phone now also work outside your Wi-Fi, encrypted with HTTPS.)
4. Stop `npm run dev` if it is running (Ctrl+C). Terminal 3 — production mode, reachable only through the tunnel:
   ```
   npm run build
   npm run start:tunnel
   ```
   (`npm run build` is needed once after code changes; after changing `.env`, just restart `npm run start:tunnel`.)
5. Your public MCP address is `https://some-random-words.trycloudflare.com/mcp/<MCP_PATH_SECRET>`.
   Quick check from your computer: `npm run mcp-smoke -- https://some-random-words.trycloudflare.com`

### Required: set up your passkey

On an HTTPS address every "Yes, pay" needs your passkey. With the tunnel address as `PUBLIC_BASE_URL` (and
`TRUST_PROXY=true`), open `https://<tunnel address>/dashboard` **on your phone**, log in, and under **Passkeys** tap
**Add passkey on this device**. Because the Quick Tunnel address changes on every start and a passkey belongs to one
address, run `npm run passkey-reset` on the computer after a tunnel restart and add a new passkey.

### Recommended: one access token per AI

Dashboard → **Agents** → create a token per AI. Claude Code: `npm run connect-claude-code`. Claude.ai and ChatGPT
usually cannot send custom headers yet, so they connect token-less via the secret path until OAuth is added.

### What you must protect while the tunnel runs

Everyone on the internet can now reach rm/mc. Protection is only:

- **Dashboard password** — change `ADMIN_PASSWORD` in `.env` to your own long, random value before going public.
- **Secret MCP path** — never paste the full URL anywhere public; screenshots count.
- **Approval tokens** — never forward an approval push or link.

Use production mode (`start:tunnel`), not `npm run dev`: the dev server prints every request path — including
your secret — into the terminal. **Stop the tunnel (Ctrl+C) when you are done.**

## 4. Claude (claude.ai or Claude Desktop)

Available on Free, Pro, Max, Ultra, Team and Enterprise plans. **The Free plan allows one custom connector.**
Claude only connects to public HTTPS addresses on port 443 (a trycloudflare address qualifies).

Pro / Max / Free:

1. Open **Customize → Connectors**.
2. Click **+ Add**, then **Add custom connector**.
3. Name: `rm/mc`. URL: your public MCP address from step 3.5. Click **Continue**.
4. Authentication: choose **No sign in**. Leave OAuth client and request headers empty. Click **Add**.
5. In a chat, open the tools/connectors menu and make sure **rm/mc** is switched on.

Team / Enterprise: an Owner adds it under **Organization settings → Connectors → Add → Custom → Web**; members then
click **Connect** under **Customize → Connectors**.

Because the Quick Tunnel address changes on every start, remove the connector (**Customize → Connectors** → three-dot
menu → **Remove**) and add it again with the new address next time.

## 5. ChatGPT

1. On the web, open **https://chatgpt.com/plugins**.
2. Click the **+** button, then **Add custom MCP server**.
3. Name: `rm/mc`. Under **Connection → Server URL** enter your public MCP address.
4. Authentication: **No authentication**. (ChatGPT offers OAuth or no authentication; it has no field for a fixed
   access key, which is why rm/mc uses a secret path.)
5. Tick **I understand and want to continue**, then **Create as a plugin**, then install the plugin.
6. In a chat type **@** and select **rm/mc**.

**Which plan is needed:** OpenAI's official page does not state it, and third-party sources disagree
(some say Plus and higher, some say Pro/Business/Enterprise/Edu only; an older "Developer mode" switch may no longer
exist). If you do not see **Add custom MCP server**, your plan or workspace settings do not allow it.

## 6. Test payments — what should happen

Use the same prompts in Claude or ChatGPT (merchant runs on your computer, rm/mc fetches it):

> If paid steps end as `unconfirmed` → `failed`, the public test facilitator is the cause, not rm/mc: see [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

| # | Say to the AI | Expected |
|---|---|---|
| a | "Get me the quote from http://localhost:4021/quote, maximum 0.05 USDC." | Paid automatically. The AI shows the quote and a transaction link. |
| b | "Get me the report from http://localhost:4021/report, maximum 1 USDC." | AI says your approval is pending → push on your phone → tap **Yes, pay** → ask the AI to check again ("Check the payment status") → it shows the report. |
| c | "Get http://localhost:4021/expensive, maximum 5 USDC." | Rejected: above the 2.00 maximum per payment, cannot be approved. |
| d | "Get http://localhost:4021/foreign, maximum 0.05 USDC." | Approval pending (recipient not on the allowlist). If you set "Recipients not on the allowlist → Reject" in the dashboard: rejected. |
| e | Dashboard → **STOP ALL PAYMENTS**, then repeat (a). | Rejected: emergency stop. Afterwards press **Resume payments**. |

Afterwards: open the dashboard log, export it if you like, and open the transaction links on
https://sepolia.basescan.org.

If the AI tries to approve on its own or claims it can change limits: it cannot. There is no tool for that — this
is the point of the test.
