import { setTimeout as pause } from "node:timers/promises";
import { RuntimeFailure } from "../adt-runtime/src/provider-execution.ts";
import { OLLAMA_RELAY_MAX_BYTES, OLLAMA_RELAY_RUNTIME, ollamaOperation,
  relayJson, relayResult, type BrowserOllamaBinding, type RelayRequest } from "../adt-runtime/src/ollama-browser-contract.ts";
import type { ModelProgress } from "../adt-runtime/src/agent-contract.ts";
import { AgentOperationFailure, boundedJson, runtimeServiceTarget, signedHeaders } from "./adt-runtime-client.ts";
import { agentDigest } from "./agent-journal.ts";
import { randomToken } from "./auth-core.ts";

type RelayEnvironment = { ADT_RUNTIME_WORKER_URL?: string; ADT_RUNTIME_AUTH_SECRET?: string };
export type OllamaRunRelay = { binding: BrowserOllamaBinding; runId: string };
const notDispatched = "Local Ollama is unavailable. Reconnect it in the tab that started this Run.";
const uncertain = "Local Ollama may have received the request. ADT could not confirm the outcome and did not repeat it.";
const commissioningError = (state: string) => state === "model_unavailable" ? "ollama_browser_model_unavailable" : "ollama_browser_required";

export async function commandOllamaRelay(env: RelayEnvironment, command: RelayRequest, fetcher: typeof fetch = fetch) {
  const target = runtimeServiceTarget(env.ADT_RUNTIME_WORKER_URL, env.ADT_RUNTIME_AUTH_SECRET, OLLAMA_RELAY_RUNTIME);
  if (!target) throw new Error("ollama_browser_relay_unavailable");
  const body = relayJson(command);
  const headers = await signedHeaders(env.ADT_RUNTIME_AUTH_SECRET!, "POST", OLLAMA_RELAY_RUNTIME, body, randomToken());
  try {
    const response = await fetcher(target, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(6_000) });
    if (!response.ok) throw new Error("ollama_browser_relay_unavailable");
    return relayResult.parse(await boundedJson(response, OLLAMA_RELAY_MAX_BYTES));
  } catch { throw new Error("ollama_browser_relay_unavailable"); }
}

export async function admitOllamaRelay(env: RelayEnvironment, scope: OllamaRunRelay, models: string[]) {
  const { state } = await commandOllamaRelay(env, { action: "admit", ...scope, models });
  if (state !== "admitted") throw new Error(commissioningError(state));
}

export async function cancelOllamaRelay(env: RelayEnvironment, scope: OllamaRunRelay) {
  await commandOllamaRelay(env, { action: "cancel", ...scope });
}

type ModelRelayScope = OllamaRunRelay & { continuationId: string; stillActive: () => Promise<boolean> };

function browserModelFailure(scope: ModelRelayScope, startedAt: number, entered: boolean, category: string, message: string,
  evidence?: RuntimeFailure["evidence"]) {
  return new AgentOperationFailure(category as ConstructorParameters<typeof AgentOperationFailure>[0], message,
    { operation: "model_progression", stage: "response", clientRequestId: scope.continuationId,
      elapsedMs: Date.now() - startedAt, outcome: entered ? "response_received" : "not_dispatched",
      providerExecutionEntered: entered, ...(evidence ? { execution: evidence } : {}) },
    category === "provider_start_ambiguous");
}

// Recovery reads only the prior chat identity. A missing or expired receipt can
// never cause the model to run again.
export async function recoverBrowserOllama(env: RelayEnvironment, scope: ModelRelayScope, turn: number) {
  const began = Date.now();
  const query = { binding: scope.binding, runId: scope.runId, id: agentDigest([scope.runId, scope.continuationId, turn, "chat"]) };
  if (!await scope.stillActive()) return;
  const status = await commandOllamaRelay(env, { action: "status", ...query }).catch(() => undefined);
  if (!status || ["waiting", "sent", "accepted", "unknown"].includes(status.state)) return;
  if (status.state === "not_dispatched" || status.state === "cancelled")
    throw browserModelFailure(scope, began, false, "provider_unavailable", notDispatched);
  if (status.state === "complete") {
    const result = await commandOllamaRelay(env, { action: "collect", ...query }).catch(() => undefined);
    if (result?.state === "collected" && "status" in result.result && result.result.status === 200 && await scope.stillActive()) {
      const { parseOllamaProgress } = await import("../adt-runtime/src/agent-models.ts");
      try { return parseOllamaProgress(result.result.body, turn); }
      catch { throw browserModelFailure(scope, began, true, "malformed_response", "Local Ollama returned an invalid model result."); }
    }
  }
  throw browserModelFailure(scope, began, true, "provider_start_ambiguous", uncertain);
}

export async function progressBrowserOllama(env: RelayEnvironment,
  scope: ModelRelayScope, input: ModelProgress) {
  const startedAt = Date.now();
  const deadline = startedAt + input.timeoutMs;
  const run = { binding: scope.binding, runId: scope.runId };
  let dispatchMayHaveOccurred = false;
  try {
    const { progressAgentModel } = await import("../adt-runtime/src/agent-models.ts");
    return await progressAgentModel(input, "", {
      browserOllamaFetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const operation = path === "/api/show" ? "show" : "chat";
        const request = ollamaOperation.parse({ operation, body: JSON.parse(String(init?.body)) });
        const id = agentDigest([scope.runId, scope.continuationId, input.turn, operation]);
        const submit = { action: "submit" as const, ...run, id, startedAt: Date.now(), deadline, request };
        let dispatched = false;
        const requireActive = async () => {
          if (await scope.stillActive()) return;
          await cancelOllamaRelay(env, run).catch(() => undefined);
          throw new RuntimeFailure("provider_unavailable", "The Run is no longer active.");
        };
        while (Date.now() < deadline && !init?.signal?.aborted) {
          await requireActive();
          // A lost submit reply can leave an accepted dispatch. Repeating the same ID
          // queries that operation, and never authorises a second local request.
          if (operation === "chat" && !dispatched) dispatchMayHaveOccurred = true;
          const result = await commandOllamaRelay(env, dispatched ? { action: "status", ...run, id } : submit);
          if (result.state === "sent" || result.state === "accepted") dispatched = true;
          else if (result.state === "waiting") { dispatched = false; dispatchMayHaveOccurred = false; }
          else if (result.state === "complete") {
            const collected = await commandOllamaRelay(env, { action: "collect", ...run, id });
            if (collected.state !== "collected") break;
            await requireActive();
            if ("error" in collected.result) {
              const { error } = collected.result;
              if (error === "response_too_large") throw new RuntimeFailure("output_too_large", "Local Ollama returned too much data.");
              if (error === "response_invalid") throw new RuntimeFailure("malformed_response", "Local Ollama returned invalid JSON.");
              throw new RuntimeFailure(operation === "chat" ? "provider_start_ambiguous" : "provider_unavailable",
                operation === "chat" ? uncertain : "The local browser could not read Ollama model information.");
            }
            const { status, body } = collected.result;
            if (status === 204 || status === 205 || status === 304) return new Response(null, { status });
            return Response.json(body, { status });
          } else if (["not_dispatched", "model_unavailable", "full", "cancelled"].includes(result.state)) {
            dispatchMayHaveOccurred = false;
            throw new RuntimeFailure(result.state === "model_unavailable" ? "model_unavailable" : "provider_unavailable", notDispatched);
          } else break;
          await pause(dispatched ? 750 : 1_500);
        }
        throw new RuntimeFailure(dispatchMayHaveOccurred ? "provider_start_ambiguous" : "provider_unavailable",
          dispatchMayHaveOccurred ? uncertain : notDispatched);
      },
    });
  } catch (error) {
    const failure = error instanceof RuntimeFailure ? error : undefined;
    const dispatched = dispatchMayHaveOccurred && (!failure || failure.category === "provider_start_ambiguous");
    const category = dispatched ? "provider_start_ambiguous" :
      failure?.category === "provider_start_ambiguous" ? "provider_unavailable" : failure?.category ?? "provider_unavailable";
    throw browserModelFailure(scope, startedAt, dispatchMayHaveOccurred, category,
      dispatched ? uncertain : failure?.safeMessage ?? "The local Ollama relay is unavailable or incompatible.", failure?.evidence);
  }
}
