/**
 * npm run passkey-reset
 *
 * Emergency: removes ALL registered passkeys (lost phone, or the tunnel address changed so the old
 * passkeys no longer match). Only possible on the computer running rm/mc — never from the dashboard or
 * via MCP. Afterwards approving is blocked until you add a new passkey in the dashboard.
 */
import { resetAllPasskeys } from "../lib/passkey";
import { getRuntime } from "../lib/runtime";

const { db } = getRuntime();
const n = resetAllPasskeys(db, "owner (command line on this computer)");
console.log(n === 0 ? "There were no passkeys." : `Removed ${n} passkey(s). This is recorded in the dashboard under "Rule changes".`);
console.log("Next: open the dashboard (at your PUBLIC_BASE_URL) on your phone, log in, and add a new passkey under Passkeys.");
process.exit(0);
