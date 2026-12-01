"use client";

import { useState } from "react";

/** Creates an agent token and shows it exactly once. */
export default function AgentTokenForm({ mcpUrlHint }: { mcpUrlHint: string }) {
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/dashboard/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, dailyLimit: limit }),
      });
      const data = (await res.json().catch(() => ({}))) as { name?: string; token?: string; error?: string };
      if (!res.ok || !data.token) throw new Error(data.error || `HTTP ${res.status}`);
      setCreated({ name: data.name!, token: data.token });
      setName("");
      setLimit("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the token.");
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className="card">
        <p className="status-ok"><strong>Token for &quot;{created.name}&quot; created.</strong></p>
        <p className="notice">Copy it now. It is shown only this once — rm/mc stores only a fingerprint (hash) of it.</p>
        <p className="mono" style={{ wordBreak: "break-all", userSelect: "all" }}>{created.token}</p>
        <p className="muted">
          In the AI client, add the request header <span className="mono">Authorization</span> with the value{" "}
          <span className="mono">Bearer &lt;token&gt;</span>, and use the MCP address {mcpUrlHint}.
        </p>
        <div className="buttons">
          <button className="btn btn-secondary" type="button" onClick={() => window.location.assign("/dashboard")}>Done — I copied it</button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={create}>
      <label>Agent name (e.g. Claude, ChatGPT)
        <input value={name} maxLength={40} required onChange={(e) => setName(e.target.value)} />
      </label>
      <label>Own daily limit in USDC (optional, rolling 24 hours, in addition to the global limits)
        <input value={limit} inputMode="decimal" placeholder="empty = no own limit" onChange={(e) => setLimit(e.target.value)} />
      </label>
      {error ? <p className="notice">{error}</p> : null}
      <div className="buttons">
        <button className="btn btn-approve" type="submit" disabled={busy}>{busy ? "Creating…" : "Create access token"}</button>
      </div>
    </form>
  );
}
