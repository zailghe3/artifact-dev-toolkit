import { getCloudflareContext } from "@opennextjs/cloudflare";
import { z } from "zod";
import { browserBridgeProof, ollamaModelNames, OLLAMA_BROWSER,
  type BrowserOllamaBinding } from "../adt-runtime/src/ollama-browser-contract.ts";
import { bridgeDigest, bridgeStub } from "./ollama-browser-gateway.ts";
import { hashSessionId } from "./auth-session-store.ts";
import { randomToken, type SessionRecord } from "./auth-core.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import type { ConnectionDescriptor } from "./workflow-connections.ts";

export const browserBridgeHeader = "x-adt-local-bridge";
type Authority = { access: RepositoryAccessContext; session: SessionRecord };
export type BrowserBridgeRequest = Authority & { request: Request };
const statusSchema = z.object({ connected: z.boolean(), waiting: z.boolean(), models: ollamaModelNames }).strict();

function proof(request: Request) {
  const [id, secret, extra] = request.headers.get(browserBridgeHeader)?.split(".") ?? [];
  const parsed = browserBridgeProof.safeParse({ id, secret });
  return parsed.success && !extra ? parsed.data : undefined;
}

async function stub(id: string) {
  const { env } = await getCloudflareContext({ async: true });
  const binding = bridgeStub(env, id);
  if (!binding || !env.SESSION_SECRET) throw new Error("ollama_browser_relay_unavailable");
  return { binding, sessionSecret: env.SESSION_SECRET };
}

async function owner(authority: Authority, secret: string, sessionSecret: string) {
  return { actorId: authority.access.githubId, repositoryId: authority.access.repositoryId,
    session: await hashSessionId(authority.session.id, sessionSecret), secret: await bridgeDigest(secret), authorizedUntil: authority.session.expiresAt };
}

export async function registerOllamaBrowser(input: BrowserBridgeRequest, reconnect: boolean) {
  const existing = reconnect ? proof(input.request) : undefined;
  if (reconnect && !existing) throw new Error("ollama_browser_required");
  const { id, secret } = existing ?? { id: crypto.randomUUID(), secret: randomToken() };
  const ticket = randomToken();
  const { binding, sessionSecret } = await stub(id);
  const response = await binding.fetch("https://ollama-relay.internal/register", { method: "POST",
    body: JSON.stringify({ ...await owner(input, secret, sessionSecret), ticket: await bridgeDigest(ticket), reconnect }) });
  if ((await response.json<{ state: string }>()).state !== "admitted") throw new Error("ollama_browser_required");
  return { id, secret, ticket };
}

export async function inspectOllamaBrowser(input: BrowserBridgeRequest | undefined, action = "inspect") {
  const bridge = input && proof(input.request);
  if (!bridge) return;
  const { binding, sessionSecret } = await stub(bridge.id);
  const response = await binding.fetch("https://ollama-relay.internal/" + action, { method: "POST",
    body: JSON.stringify(await owner(input, bridge.secret, sessionSecret)) });
  const value: unknown = await response.json();
  if (action === "disconnect") return;
  const parsed = statusSchema.safeParse(value);
  if (parsed.success) return { id: bridge.id, ...parsed.data };
}

export function browserModels(connections: Iterable<ConnectionDescriptor>) {
  const models = [...connections].filter(connection => connection.adapter === OLLAMA_BROWSER).map(connection => {
    if (!connection.defaultModel) throw new Error("model_required");
    return connection.defaultModel;
  });
  return [...new Set(models)].sort();
}

export async function requireOllamaBrowser(input: BrowserBridgeRequest | undefined, models: string[]): Promise<BrowserOllamaBinding> {
  if (!input) throw new Error("ollama_browser_required");
  const status = await inspectOllamaBrowser(input);
  if (!status?.connected) throw new Error("ollama_browser_required");
  if (models.some(model => !status.models.includes(model))) throw new Error("ollama_browser_model_unavailable");
  return { version: 1, id: status.id, actorId: input.access.githubId, repositoryId: input.access.repositoryId };
}

export async function inspectOllamaRun(binding: BrowserOllamaBinding, runId: string) {
  const target = await stub(binding.id);
  const response = await target.binding.fetch("https://ollama-relay.internal/run-status", {
    method: "POST", body: JSON.stringify({ binding, runId }),
  });
  const status = z.object({ connected: z.boolean(), waiting: z.boolean() }).strict().safeParse(await response.json());
  return status.success ? status.data : { connected: false, waiting: false };
}
