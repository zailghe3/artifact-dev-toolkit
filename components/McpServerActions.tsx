"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";

export function McpServerActions({ id, fileSha }: { id: string; fileSha: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(kind: "discover" | "delete") {
    if (busy || kind === "delete" && !confirm("Delete this MCP server and its credential?")) return;
    setBusy(true);
    setError("");
    try {
      await apiRequest('/api/tools/mcp/' + id + (kind === "discover" ? "/discover" : ""), {
        method: kind === "delete" ? "DELETE" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileSha }),
      });
    } catch (failure) {
      setError(apiErrorMessage(failure, kind === "discover" ? "MCP discovery failed." : "The MCP server could not be deleted.",
        "Refresh the tool catalogue and check the server before repeating the action."));
      return;
    } finally {
      setBusy(false);
    }
    router.refresh();
  }
  return <div>
    <div className="flex gap-2">
      <button disabled={busy} onClick={() => void act("discover")}>Discover tools</button>
      <button disabled={busy} onClick={() => void act("delete")}>Delete</button>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}
