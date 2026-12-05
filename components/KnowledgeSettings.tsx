"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { z } from "zod";
import { knowledgeSettingsRecordSchema } from "@/adt-runtime/src/knowledge-search-contract";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import { buttonStyles } from "@/components/Ui";

const recordSchema = knowledgeSettingsRecordSchema.extend({ canMaintain: z.boolean() });
const settingsSchema = recordSchema.extend({
  connections: z.array(z.object({ id: z.string(), name: z.string(), provider: z.enum(["openai", "ollama"]) })),
});
const dimensionsByModel = new Map([["text-embedding-3-small", 1536], ["text-embedding-3-large", 3072], ["text-embedding-ada-002", 1536]]);

export function KnowledgeSettings() {
  const [data, setData] = useState<z.infer<typeof settingsSchema>>();
  const [enabled, setEnabled] = useState(false);
  const [connectionId, setConnectionId] = useState("");
  const [model, setModel] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [protocol, setProtocol] = useState<"native" | "openai-compatible">("native");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest("/api/settings/knowledge", { signal: controller.signal }, undefined, { schema: settingsSchema })
      .then(record => {
        setData(record);
        setEnabled(record.enabled);
        setConnectionId(record.settings?.connectionId ?? "");
        setModel(record.settings?.model ?? "");
        setDimensions(record.settings ? String(record.settings.dimensions) : "");
        setProtocol(record.settings?.protocol ?? "native");
      })
      .catch(value => { if (!controller.signal.aborted) setError(apiErrorMessage(value, "Knowledge settings are unavailable.")); });
    return () => controller.abort();
  }, []);

  const connection = data?.connections.find(value => value.id === connectionId);
  const suggestedDimensions = connection?.provider === "openai" ? dimensionsByModel.get(model) : undefined;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.canMaintain || pending) return;
    setPending(true);
    setError("");
    setMessage("");
    try {
      const settings = enabled ? { connectionId, model, dimensions: dimensions ? Number(dimensions) : suggestedDimensions,
        protocol: connection?.provider === "ollama" ? protocol : "openai-compatible" } : data.settings;
      const saved = await apiRequest("/api/settings/knowledge", { method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { enabled, settings }, revision: data.revision }) }, undefined, { schema: recordSchema });
      setData({ ...data, ...saved });
      setMessage(saved.enabled ? "Settings saved. Check index readiness and refresh the index if needed." :
        "Semantic indexing disabled. Lexical search is available.");
    } catch (value) {
      setError(apiErrorMessage(value, "Knowledge settings could not be saved."));
    } finally { setPending(false); }
  }

  return <section id="knowledge" className="adt-panel scroll-mt-20">
    <h2 className="text-lg font-semibold">Knowledge indexing</h2>
    <p className="mt-1 text-sm"><Link className="underline" href="/advisor/knowledge">Check readiness and maintain the index</Link></p>
    {error && <p role="alert" className="mt-2 text-sm">{error}</p>}
    {!data && !error && <p role="status" className="mt-2 text-sm">Loading knowledge settings…</p>}
    {data?.migrationInvalid && <p role="alert" className="mt-2 text-sm">The legacy configuration was incomplete or invalid. Select an embedding Connection and model to enable semantic indexing.</p>}
    {data && !data.canMaintain && <p className="mt-2 text-sm">{data.enabled && data.settings
      ? `Enabled for ${data.settings.model} (${data.settings.dimensions} dimensions) through ${data.settings.connectionId}.`
      : "Semantic indexing is disabled."}</p>}
    {data?.canMaintain && <form onSubmit={save} className="mt-3 grid max-w-lg gap-3 text-sm">
      <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> Enable semantic indexing</label>
      {enabled && <>
        <label className="grid gap-1">Connection
          <select className="rounded border bg-background p-2" required value={connectionId} onChange={event => setConnectionId(event.target.value)}>
            <option value="">Choose a Connection</option>
            {connectionId && !connection && <option value={connectionId} disabled>{connectionId} (unavailable)</option>}
            {data.connections.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1">Embedding model
          <input className="rounded border bg-background p-2" required maxLength={160} value={model} onChange={event => setModel(event.target.value)} />
        </label>
        <label className="grid gap-1">Dimensions
          <input className="rounded border bg-background p-2" type="number" min="1" max="4096" required={!suggestedDimensions}
            placeholder={suggestedDimensions?.toString()} value={dimensions} onChange={event => setDimensions(event.target.value)} />
        </label>
        {connection?.provider === "ollama" && <label className="grid gap-1">Ollama embedding protocol
          <select className="rounded border bg-background p-2" value={protocol}
            onChange={event => setProtocol(event.target.value === "native" ? "native" : "openai-compatible")}>
            <option value="native">Ollama native</option>
            <option value="openai-compatible">OpenAI compatible</option>
          </select>
        </label>}
      </>}
      <button type="submit" className={buttonStyles.primary + " w-fit"} disabled={pending || enabled && !connection}>Save knowledge settings</button>
      {message && <p role="status">{message}</p>}
    </form>}
  </section>;
}
