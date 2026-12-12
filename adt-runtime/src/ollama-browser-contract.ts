import { z } from "zod";

export const OLLAMA_BROWSER = "ollama-browser";
export const OLLAMA_RELAY_SOCKET = "/api/local-ollama/socket";
export const OLLAMA_RELAY_RUNTIME = "/api/local-ollama/runtime";
export const OLLAMA_RELAY_PROTOCOL = "adt-ollama-v1";
export const OLLAMA_LOCAL_ORIGIN = "http://localhost:11434";
export const OLLAMA_RECONNECT_MS = 60_000;
export const OLLAMA_RELAY_MAX_BYTES = 1_200_000;
export const OLLAMA_RELAY_BODY_BYTES = 1_100_000;
export const OLLAMA_BRIDGE_LEASE_MS = 300_000;
export const OLLAMA_RESULT_RETENTION_MS = 300_000;
export const OLLAMA_HANDOFF_VERSION = 2;
export const OLLAMA_MAX_DURATION_MS = 900_000;

export const bridgeId = z.uuid();
export const bridgeSecret = z.string().regex(/^[0-9a-f]{64}$/);
export const browserBridgeProof = z.object({ id: bridgeId, secret: bridgeSecret }).strict();
export const browserOllamaBinding = z.object({ version: z.literal(1), id: bridgeId,
  actorId: z.number().int().positive(), repositoryId: z.number().int().positive() }).strict();
export type BrowserOllamaBinding = z.infer<typeof browserOllamaBinding>;

const model = z.string().min(1).max(120).regex(/^[^\s\x00-\x1f\x7f]+$/u);
export const ollamaModelNames = z.array(model).max(256);
const object = z.record(z.string(), z.unknown());
const safeName = z.string().min(1).max(128);
const message = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().max(131_072),
  tool_name: safeName.optional(),
  tool_calls: z.array(z.object({ type: z.literal("function"), function: z.object({
    index: z.number().int().nonnegative(), name: safeName, arguments: object,
  }).strict() }).strict()).max(16).optional(),
}).strict();
export const ollamaOperation = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("tags") }).strict(),
  z.object({ operation: z.literal("show"), body: z.object({ model }).strict() }).strict(),
  z.object({ operation: z.literal("chat"), body: z.object({
    model, messages: z.array(message).min(1).max(150),
    stream: z.literal(false), format: object.optional(),
    options: z.object({ num_predict: z.number().int().min(1).max(32768) }).strict(),
    tools: z.array(z.object({ type: z.literal("function"), function: z.object({
      name: safeName, description: z.string().max(2048), parameters: object,
    }).strict() }).strict()).max(132).optional(),
  }).strict() }).strict(),
]);
export type OllamaOperation = z.infer<typeof ollamaOperation>;

const identity = { id: z.string().regex(/^[0-9a-f]{64}$/), generation: z.uuid() };
export const ollamaLocalFailure = z.enum(["ollama_unavailable", "cors_restricted", "permission_denied",
  "unsupported_browser", "response_invalid", "response_too_large", "timeout"]);
export const ollamaLocalResult = z.union([
  z.object({ status: z.number().int().min(200).max(599), body: object }).strict(),
  z.object({ error: ollamaLocalFailure }).strict(),
]);
export const relayBrowserMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), models: ollamaModelNames }).strict(),
  z.object({ type: z.literal("accept"), ...identity }).strict(),
  z.object({ type: z.literal("result"), ...identity, result: ollamaLocalResult }).strict(),
]);
export const relaySocketMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }).strict(),
  z.object({ type: z.literal("dispatch"), ...identity, request: ollamaOperation, deadline: z.number().int() }).strict(),
  z.object({ type: z.literal("execute"), ...identity }).strict(),
  z.object({ type: z.literal("cancel"), ...identity }).strict(),
]);
const scope = { handoffVersion: z.literal(OLLAMA_HANDOFF_VERSION), binding: browserOllamaBinding, runId: z.uuid() };
const operationId = identity.id;
export const relayRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("admit"), ...scope, models: ollamaModelNames.min(1) }).strict(),
  z.object({ action: z.literal("submit"), ...scope, id: operationId, startedAt: z.number().int(), deadline: z.number().int(), request: ollamaOperation }).strict(),
  z.object({ action: z.literal("status"), ...scope, id: operationId }).strict(),
  z.object({ action: z.literal("read-result"), ...scope, id: operationId }).strict(),
  z.object({ action: z.literal("ack-result"), ...scope, id: operationId, receipt: z.uuid() }).strict(),
  z.object({ action: z.literal("cancel"), ...scope }).strict(),
]);
export type RelayRequest = z.infer<typeof relayRequest>;
export const relayResult = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["admitted","waiting","sent","accepted","complete","not_dispatched","uncertain",
    "cancelled","unknown","unavailable","model_unavailable","full","denied","acknowledged"]) }).strict(),
  z.object({ state: z.literal("result"), receipt: z.uuid(), result: ollamaLocalResult }).strict(),
]);
export function relayJson(value: unknown, max = OLLAMA_RELAY_MAX_BYTES) {
  const raw = JSON.stringify(value);
  if (new TextEncoder().encode(raw).byteLength > max) throw new Error("ollama_relay_payload_too_large");
  return raw;
}
