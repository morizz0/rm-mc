/**
 * npm run phone-setup            — shows YOU (in your own terminal) what to enter in the ntfy app
 * npm run phone-setup -- --test  — additionally sends a harmless test push
 */
import { loadEnv } from "../lib/config";

loadEnv();
const server = process.env.NTFY_SERVER || "https://ntfy.sh";
const topic = process.env.NTFY_TOPIC;
if (!topic) {
  console.error("NTFY_TOPIC is missing — run `npm run secrets` first.");
  process.exit(1);
}

console.log("Keep this private — anyone with the topic name can read your rm/mc pushes.\n");
console.log(`ntfy server:   ${server}`);
console.log(`ntfy topic:    ${topic}`);
console.log(`Approval pages open at: ${process.env.PUBLIC_BASE_URL || "http://localhost:3000"}`);

if (process.argv.includes("--test")) {
  const res = await fetch(server, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic, title: "rm/mc test", message: "If you can read this, push notifications work.", tags: ["white_check_mark"] }),
  });
  console.log(res.ok ? "\nTest push sent." : `\nTest push failed: HTTP ${res.status}`);
}
