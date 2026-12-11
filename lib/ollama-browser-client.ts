import {
  OLLAMA_LOCAL_ORIGIN, OLLAMA_RELAY_BODY_BYTES, OLLAMA_RELAY_MAX_BYTES, OLLAMA_RELAY_PROTOCOL, OLLAMA_RELAY_SOCKET,
  browserBridgeProof, ollamaModelNames, ollamaOperation, relayJson, relaySocketMessage, type OllamaOperation,
  type ollamaLocalResult,
} from "../adt-runtime/src/ollama-browser-contract.ts";
import type { z } from "zod";
import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";

type Proof = z.infer<typeof browserBridgeProof>;
type LocalResult = z.infer<typeof ollamaLocalResult>;
type State = { status: "disconnected" | "connecting" | "connected" | "unavailable" | "reconnecting";
  models: string[]; issue?: string; id?: string };
const disconnected: State = { status: "disconnected", models: [] };
const savedKey = "adt.local-ollama.bridge";
const listeners = new Set<() => void>();
let state = disconnected;
let proof: Proof | undefined;
let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let renewTimer: ReturnType<typeof setInterval> | undefined;
let unlock: (() => void) | undefined;
let attempt = 0;
let port = 11434;
let resumed = false;
const active = new Map<string, { generation: string; request: OllamaOperation; deadline: number; abort?: AbortController }>();
const issues: Record<string, string> = {
  ollama_unavailable: "Local Ollama could not be reached. Start Ollama and check its port and the tab’s Local Network Access permission.",
  cors_restricted: "Ollama is reachable, but the browser could not read its response. Set OLLAMA_ORIGINS to this ADT origin and restart Ollama.",
  permission_denied: "This browser denied access to local Ollama. Allow Local Network Access for this ADT origin.",
  unsupported_browser: "This browser context cannot run the local bridge. Open ADT over HTTPS in a regular Chromium tab.",
  response_invalid: "Local Ollama returned an unexpected response.",
  response_too_large: "Local Ollama returned a response that exceeded ADT’s size limit.",
  timeout: "Local Ollama did not respond before the deadline.",
  session: "Your ADT browser session expired or lost repository access. Sign in again to connect local Ollama.",
  relay: "ADT could not connect the relay. Verify access and the deployed Worker version.",
};

export const subscribeOllama = (listen: () => void) => { listeners.add(listen); return () => { listeners.delete(listen); }; };
export const localOllamaState = () => state;
export const serverOllamaState = () => disconnected;

function update(next: State) {
  state = next;
  for (const notify of listeners) notify();
}

export function ollamaBridgeHeaders(): Record<string, string> {
  return proof ? { "x-adt-local-bridge": proof.id + "." + proof.secret } : {};
}

async function relay(action: string) {
  const response = await fetch("/api/local-ollama", { method: "POST", redirect: "error",
    headers: { "content-type": "application/json", ...ollamaBridgeHeaders() },
    body: JSON.stringify({ action }), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error([401, 403].includes(response.status) ? "session" : "relay");
  return response.json() as Promise<Record<string, unknown>>;
}

const waitForTab = (id: string, epoch: number) => new Promise<boolean>(resolve => {
  void navigator.locks.request("adt.local-ollama." + id, { ifAvailable: true }, lock => {
    if (!lock || epoch !== attempt) { resolve(false); return; }
    return new Promise<void>(release => { unlock = release; resolve(true); });
  }).catch(() => resolve(false));
});

function stopSocket() {
  clearInterval(renewTimer);
  clearTimeout(reconnectTimer);
  for (const task of active.values()) task.abort?.abort();
  active.clear();
  socket?.close();
  socket = undefined;
}

function remember() {
  try {
    if (proof) sessionStorage.setItem(savedKey, JSON.stringify({ ...proof, port }));
    else sessionStorage.removeItem(savedKey);
  } catch { /* the bridge can still be used until this document closes */ }
}

async function permissionDenied() {
  for (const name of ["loopback-network", "local-network-access", "local-network"]) {
    try {
      if ((await navigator.permissions.query({ name: name as PermissionName })).state === "denied") return true;
    } catch { /* permission name is browser-specific */ }
  }
  return false;
}

export async function fetchLocalOllama(operation: OllamaOperation, localPort: number, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<LocalResult> {
  const request = ollamaOperation.parse(operation);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65_535) return { error: "unsupported_browser" };
  const url = new URL(OLLAMA_LOCAL_ORIGIN);
  url.port = String(localPort);
  url.pathname = "/api/" + request.operation;
  const shared = { credentials: "omit" as const, redirect: "error" as const, signal };
  let response: Response;
  try {
    response = await fetcher(url, request.operation === "tags" ? shared : {
      ...shared, method: "POST", headers: { "content-type": "application/json" }, body: relayJson(request.body, OLLAMA_RELAY_BODY_BYTES),
    });
  } catch {
    if (signal.aborted) return { error: "timeout" };
    if (typeof navigator !== "undefined" && await permissionDenied()) return { error: "permission_denied" };
    // An opaque read can establish reachability when the browser conceals a CORS error.
    try {
      const probe = new URL(url);
      probe.pathname = "/api/tags";
      const result = await fetcher(probe, { ...shared, mode: "no-cors",
        signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) });
      if (result.type === "opaque") return { error: "cors_restricted" };
    } catch { /* browser does not disclose why the request failed */ }
    return { error: "ollama_unavailable" };
  }
  try {
    const body = await readResponseJson(response, OLLAMA_RELAY_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "response_invalid" };
    return { status: response.status, body: body as Record<string, unknown> };
  } catch (error) {
    if (signal.aborted) return { error: "timeout" };
    return { error: error instanceof ResponseJsonError && error.causeCode === "response_too_large"
      ? "response_too_large" : "response_invalid" };
  }
}

export async function loadLocalOllamaModels(localPort = port) {
  const result = await fetchLocalOllama({ operation: "tags" }, localPort, AbortSignal.timeout(8_000));
  if ("error" in result) throw new Error(result.error);
  if (result.status !== 200 || !Array.isArray(result.body.models)) throw new Error("response_invalid");
  return [...new Set(ollamaModelNames.parse(result.body.models.filter(item => !item?.remote_host && !item?.remote_model).map(item => item?.model ?? item?.name)))].sort();
}

async function openSocket(ticket: string, models: string[], epoch: number) {
  const url = new URL(OLLAMA_RELAY_SOCKET, location.href);
  url.protocol = "wss:";
  const ws = new WebSocket(url, [OLLAMA_RELAY_PROTOCOL, proof!.id + "." + ticket]);
  socket = ws;
  const opening = setTimeout(() => { if (socket === ws && state.status !== "connected") ws.close(); }, 10_000);
  ws.addEventListener("message", event => {
    if (socket !== ws || typeof event.data !== "string" || event.data.length > OLLAMA_RELAY_MAX_BYTES) return;
    try {
      const parsed = relaySocketMessage.parse(JSON.parse(event.data));
      if (parsed.type === "ready") {
        clearTimeout(opening);
        update({ status: "connected", models, id: proof!.id });
        return;
      }
      const { id, generation } = parsed;
      const task = active.get(id);
      if (parsed.type === "dispatch") {
        const now = Date.now();
        for (const [key, pending] of active) if (pending.deadline <= now) {
          pending.abort?.abort();
          active.delete(key);
        }
        if (active.has(id) || active.size >= 4 || parsed.deadline <= now) return;
        active.set(id, { generation, request: parsed.request, deadline: parsed.deadline });
        ws.send(relayJson({ type: "accept", id, generation }));
      } else if (!task || task.generation !== generation) return;
      else if (parsed.type === "cancel") {
        task.abort?.abort();
        active.delete(id);
      } else if (!task.abort) {
        if (task.deadline <= Date.now()) { active.delete(id); return; }
        const abort = new AbortController();
        task.abort = abort;
        const delay = Math.max(1, Math.min(900_000, task.deadline - Date.now()));
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(delay)]);
        void fetchLocalOllama(task.request, port, signal).then(result => {
          if (socket !== ws || active.get(id) !== task || abort.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
          let data: string;
          try { data = relayJson({ type: "result", id, generation, result }); }
          catch { data = relayJson({ type: "result", id, generation, result: { error: "response_too_large" } }); }
          ws.send(data);
          if ("error" in result && ["ollama_unavailable","permission_denied","cors_restricted"].includes(result.error)) {
            update({ status: "unavailable", models: [], id: proof?.id, issue: issues[result.error] });
            ws.close(1000);
          }
        }).catch(() => ws.close()).finally(() => { if (active.get(id) === task) active.delete(id); });
      }
    } catch { ws.close(1008, "Invalid local model message"); }
  });
  ws.addEventListener("open", () => ws.send(relayJson({ type: "ready", models })));
  ws.addEventListener("close", () => {
    if (socket !== ws || epoch !== attempt || !proof) return;
    stopSocket();
    update({ status: "reconnecting", issue: issues.relay, models: [], id: proof.id });
    reconnectTimer = setTimeout(() => { void connectLocalOllama(port, true); }, 2_500);
  });
  ws.addEventListener("close", () => clearTimeout(opening), { once: true });
  renewTimer = setInterval(() => {
    void relay("renew").then(value => { if (socket === ws && value.connected !== true) ws.close(); })
      .catch(() => { if (socket === ws) ws.close(); });
  }, 120_000);
}

export async function connectLocalOllama(localPort: number, reconnect = false) {
  const epoch = ++attempt;
  stopSocket();
  port = localPort;
  try {
    if (location.protocol !== "https:" || typeof WebSocket !== "function" || !navigator.locks)
      throw new Error("unsupported_browser");
    update({ status: reconnect ? "reconnecting" : "connecting", models: [], id: proof?.id });
    const models = await loadLocalOllamaModels(localPort);
    if (epoch !== attempt) return;
    const result = await relay(reconnect ? "reattach" : "connect");
    if (epoch !== attempt) return;
    const ticket = result.ticket;
    const credentials = browserBridgeProof.parse({ id: result.id, secret: result.secret });
    if (typeof ticket !== "string") throw new Error("relay");
    if (!unlock && !await waitForTab(credentials.id, epoch)) throw new Error("relay");
    if (epoch !== attempt) return;
    proof = credentials;
    remember();
    await openSocket(ticket, models, epoch);
  } catch (error) {
    if (epoch !== attempt) return;
    const detail = error instanceof Error ? issues[error.message] : undefined;
    update({ status: reconnect ? "reconnecting" : "unavailable", issue: detail ?? issues.relay, models: [], id: proof?.id });
    if (error instanceof Error && error.message === "session") {
      disconnectLocalOllama();
      update({ status: "unavailable", issue: detail, models: [] });
      return;
    }
    if (reconnect && proof) reconnectTimer = setTimeout(() => { void connectLocalOllama(port, true); }, 6_000);
  }
}

export function restoreLocalOllama() {
  if (resumed) return;
  resumed = true;
  try {
    if ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type !== "reload") {
      sessionStorage.removeItem(savedKey);
      return;
    }
    const saved = JSON.parse(sessionStorage.getItem(savedKey) ?? "null");
    if (!saved) return;
    const stored = browserBridgeProof.parse({ id: saved.id, secret: saved.secret });
    void waitForTab(stored.id, attempt).then(acquired => {
      if (!acquired) { sessionStorage.removeItem(savedKey); return; }
      proof = stored;
      void connectLocalOllama(Number(saved.port), true);
    });
  } catch { /* unavailable session storage means this tab needs explicit activation */ }
}

export function disconnectLocalOllama() {
  attempt++;
  if (proof) void relay("disconnect").catch(() => undefined);
  stopSocket();
  unlock?.();
  unlock = undefined;
  proof = undefined;
  remember();
  update(disconnected);
}

export async function testLocalOllamaModel(model: string) {
  const result = await fetchLocalOllama({ operation: "show", body: { model } }, port, AbortSignal.timeout(8_000));
  if ("error" in result) return issues[result.error];
  if (result.body.remote_host || result.body.remote_model) return "This model runs remotely. Select an installed local model.";
  return result.status === 200 ? "Local Ollama returned model information." : "Local Ollama could not find or verify this model.";
}

export async function localOllamaRelayStatus(runId: string) {
  const response = await fetch("/api/local-ollama?run=" + encodeURIComponent(runId), {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("relay");
  return response.json() as Promise<{ id: string; connected: boolean; waiting: boolean } | null>;
}
