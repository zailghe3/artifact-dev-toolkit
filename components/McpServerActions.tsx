"use client";
import { z } from "zod";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { apiErrorMessage, apiRequest, fetchApiResponse, invalidApiResponse } from "@/lib/api-request";

export function McpServerActions({ id, fileSha }: { id: string; fileSha: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(kind: "discover" | "delete") {
    if (busy || kind === "delete" && !confirm("Delete this MCP server and its credential?")) return;
    setBusy(true);
    setError("");
    try {
      const url = '/api/tools/mcp/' + encodeURIComponent(id);
      const init = { method: kind === "delete" ? "DELETE" : "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ fileSha }) };
      if (kind === "delete") {
        const response = await fetchApiResponse(url, init);
        if (response.status !== 204) throw invalidApiResponse(response.status, true);
      } else {
        await apiRequest(url + "/discover", init, fetch, { schema: z.object({
          definition: z.object({ id: z.literal(id) }), fileSha: z.string().min(1).max(100),
        }) });
      }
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
