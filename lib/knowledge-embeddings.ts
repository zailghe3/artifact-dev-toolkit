import { z } from "zod";
import { KNOWLEDGE_CHUNK_VERSION, type EmbeddingConfiguration } from "../adt-runtime/src/knowledge-search-contract.ts";
import { validateDirectOllamaConfiguration, withDirectOllama } from "../adt-runtime/src/ollama-direct.ts";
import { providerPost } from "../adt-runtime/src/provider-http.ts";
import { agentDigest } from "./agent-journal.ts";
import type { ResolvedConnection } from "./workflow-connections.ts";

const EMBEDDING_VERSION = 1;

function embeddingTuning(env: Record<string, string | undefined>) {
  const batchSize = z.coerce.number().int().min(1).max(8).parse(env.ADT_RUNTIME_EMBEDDING_BATCH_SIZE ?? 4);
  const timeoutMs = z.coerce.number().int().min(500).max(10_000).parse(env.ADT_RUNTIME_EMBEDDING_TIMEOUT_MS ?? 5_000);
  return { batchSize, timeoutMs };
}

export type KnowledgeEmbedder = {
  key: string;
  provider: "openai" | "ollama";
  model: string;
  dimensions: number;
  batchSize: number;
  current?(database: import("../adt-runtime/src/workflow-database.ts").PostgresWorkflowDatabase): Promise<boolean>;
  embed(text: string[]): Promise<number[][]>;
};

export function validEmbedding(value: unknown, dimensions: number): value is number[] {
  return Array.isArray(value) && value.length === dimensions &&
    value.every(number => typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= 1e10) &&
    value.some(number => Math.abs(number) >= 1e-20);
}

/** Separately selected model and purpose. A chat invitation never grants embedding authority. */
export function knowledgeEmbedder(
  settings: EmbeddingConfiguration, connection: ResolvedConnection,
  env: Record<string, string | undefined>, fetcher?: typeof fetch,
): KnowledgeEmbedder {
  const { model, dimensions, protocol } = settings;
  const { batchSize, timeoutMs } = embeddingTuning(env);
  const ollama = connection.adapter === "ollama-chat";
  if (!ollama && connection.adapter !== "openai-responses" && connection.adapter !== "openai-agents") {
    throw new Error("embedding_connection_unsupported");
  }
  const provider = ollama ? "ollama" : "openai";
  const target = ollama
    ? validateDirectOllamaConfiguration(connection.providerConfiguration)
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
    const post = (dependencies: Parameters<typeof providerPost>[5]) =>
      providerPost(url, headers, { model, input: text, ...options }, timeoutMs, 200, dependencies);
    const result = ollama ? await withDirectOllama(target, timeoutMs, { fetcher }, (_, deps) => post(deps))
      : await post({ fetcher });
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
