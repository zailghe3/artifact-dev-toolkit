import { z } from "zod";
import { KNOWLEDGE_CHUNK_VERSION } from "../adt-runtime/src/knowledge-search-contract.ts";
import { parseOllamaAllowedBaseUrls, parseOllamaConfiguration, assertOllamaEndpoint } from "../adt-runtime/src/ollama-configuration.ts";
import { providerPost } from "../adt-runtime/src/provider-http.ts";
import { agentDigest } from "./agent-journal.ts";
import type { ResolvedConnection } from "./workflow-connections.ts";

const settingsSchema = z.object({
  connectionId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  model: z.string().trim().min(1).max(160),
  dimensions: z.coerce.number().int().min(1).max(4096),
  protocol: z.enum(["native", "openai-compatible"]).default("native"),
  batchSize: z.coerce.number().int().min(1).max(8).default(4),
  timeoutMs: z.coerce.number().int().min(500).max(10_000).default(5_000),
});

const EMBEDDING_VERSION = 1;

export function embeddingSettings(env: Record<string, string | undefined>) {
  if (!env.ADT_RUNTIME_EMBEDDING_CONNECTION && !env.ADT_RUNTIME_EMBEDDING_MODEL && !env.ADT_RUNTIME_EMBEDDING_DIMENSIONS) return undefined;
  return settingsSchema.parse({
    connectionId: env.ADT_RUNTIME_EMBEDDING_CONNECTION, model: env.ADT_RUNTIME_EMBEDDING_MODEL,
    dimensions: env.ADT_RUNTIME_EMBEDDING_DIMENSIONS, batchSize: env.ADT_RUNTIME_EMBEDDING_BATCH_SIZE,
    timeoutMs: env.ADT_RUNTIME_EMBEDDING_TIMEOUT_MS, protocol: env.ADT_RUNTIME_EMBEDDING_PROTOCOL,
  });
}

export type KnowledgeEmbedder = {
  key: string;
  provider: "openai" | "ollama";
  model: string;
  dimensions: number;
  batchSize: number;
  embed(text: string[]): Promise<number[][]>;
};

export function validEmbedding(value: unknown, dimensions: number): value is number[] {
  return Array.isArray(value) && value.length === dimensions &&
    value.every(number => typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= 1e10) &&
    value.some(number => Math.abs(number) >= 1e-20);
}

/** Separately selected model and purpose. A chat invitation never grants embedding authority. */
export function knowledgeEmbedder(
  settings: NonNullable<ReturnType<typeof embeddingSettings>>, connection: ResolvedConnection,
  env: Record<string, string | undefined>, fetcher?: typeof fetch,
): KnowledgeEmbedder {
  const { model, dimensions, batchSize, timeoutMs, protocol } = settings;
  const ollama = connection.adapter === "ollama-chat";
  if (!ollama && connection.adapter !== "openai-responses" && connection.adapter !== "openai-agents") {
    throw new Error("embedding_connection_unsupported");
  }
  const provider = ollama ? "ollama" : "openai";
  const target = ollama
    ? assertOllamaEndpoint(parseOllamaConfiguration(connection.providerConfiguration),
      parseOllamaAllowedBaseUrls(env.ADT_RUNTIME_OLLAMA_ALLOWED_BASE_URLS))
    : { baseUrl: "https://api.openai.com", authMode: "bearer" as const };
  if (!connection.enabled || (target.authMode === "bearer") !== Boolean(connection.credential))
    throw new Error("embedding_connection_unavailable");
  const nativeOllama = ollama && protocol === "native";
  const key = agentDigest([EMBEDDING_VERSION, KNOWLEDGE_CHUNK_VERSION, settings.connectionId, provider, target.baseUrl,
    nativeOllama ? "ollama-native" : "openai-compatible", model, dimensions]);
  const headers: Record<string, string> = target.authMode === "bearer" ? { authorization: `Bearer ${connection.credential}` } : {};

  return { key, provider, model, dimensions, batchSize, async embed(text) {
    if (!text.length || text.length > batchSize || text.some(value => !value || Buffer.byteLength(value) > 8192)) {
      throw new Error("embedding_input_invalid");
    }
    const url = target.baseUrl + (nativeOllama ? "/api/embed" : "/v1/embeddings");
    const options = nativeOllama ? { truncate: false }
      : { encoding_format: "float", ...(model.startsWith("text-embedding-3-") ? { dimensions } : {}) };
    const result = await providerPost(url, headers, { model, input: text, ...options }, timeoutMs, 200, { fetcher });
    const vectors = nativeOllama
      ? z.object({ embeddings: z.array(z.unknown()).max(batchSize) }).parse(result).embeddings
      : z.object({ data: z.array(z.object({ index: z.number().int().nonnegative(), embedding: z.unknown() })).max(batchSize) })
        .parse(result).data.sort((a, b) => a.index - b.index).map(({ index, embedding }, position) => index === position ? embedding : null);
    if (vectors.length !== text.length || !vectors.every(value => validEmbedding(value, dimensions))) {
      throw new Error("embedding_response_invalid");
    }
    return vectors;
  } };
}
