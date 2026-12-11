import {
  OLLAMA_RELAY_MAX_BYTES, OLLAMA_RELAY_PROTOCOL, OLLAMA_RELAY_RUNTIME, OLLAMA_RELAY_SOCKET,
  bridgeId, bridgeSecret, relayRequest,
} from "../adt-runtime/src/ollama-browser-contract.ts";
import { ADT_RUNTIME_PROTOCOL, signedHeaders } from "./adt-runtime-client.ts";
import { constantTimeEqual, isSessionId, noStoreHeaders, productionSessionCookieName } from "./auth-core.ts";
import { findSession, hashSessionId } from "./auth-session-store.ts";
import { readBoundedText } from "./bounded-json.ts";

export async function bridgeDigest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function bridgeStub(env: CloudflareEnv, id: string) {
  return env.OLLAMA_BROWSER_RELAY?.getByName(id);
}

const reject = (status: number) => Response.json({ state: "denied" }, { status, headers: noStoreHeaders });

export function isOllamaRelayRequest(request: Request) {
  const path = new URL(request.url).pathname;
  return path === OLLAMA_RELAY_RUNTIME || path === OLLAMA_RELAY_SOCKET;
}

export async function handleOllamaRelay(request: Request, env: CloudflareEnv) {
  const url = new URL(request.url);
  if (url.search) return reject(400);
  if (url.pathname === OLLAMA_RELAY_SOCKET) {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
        request.headers.get("Origin") !== url.origin) return reject(403);
    const [protocol, wire, extra] = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map(part => part.trim()) ?? [];
    const [id, ticket, excess] = wire?.split(".") ?? [];
    const cookie = request.headers.get("Cookie")?.split(";").map(item => item.trim())
      .find(item => item.startsWith(productionSessionCookieName + "="))?.split("=")[1];
    if (protocol !== OLLAMA_RELAY_PROTOCOL || extra || excess || !bridgeId.safeParse(id).success ||
        !bridgeSecret.safeParse(ticket).success || !isSessionId(cookie)) return reject(403);
    const stub = bridgeStub(env, id);
    if (!stub || !env.AUTH_SESSIONS_DB || !env.SESSION_SECRET) return reject(503);
    const session = await findSession(env.AUTH_SESSIONS_DB, env.SESSION_SECRET, cookie!).catch(() => undefined);
    const authorization = session?.repositoryAuthorization;
    if (!session || authorization?.state !== "authorized" || !authorization.repositoryId) return reject(403);
    return stub.fetch("https://ollama-relay.internal/socket", { headers: {
      upgrade: "websocket", "x-adt-bridge-session": await hashSessionId(session.id, env.SESSION_SECRET),
      "x-adt-bridge-actor": String(session.githubId), "x-adt-bridge-repository": String(authorization.repositoryId),
      "x-adt-bridge-ticket": await bridgeDigest(ticket),
    } });
  }

  if (request.method !== "POST" || request.headers.get("Origin") ||
      request.headers.get("x-adt-protocol") !== ADT_RUNTIME_PROTOCOL) return reject(401);
  const secret = env.ADT_RUNTIME_AUTH_SECRET;
  const timestamp = request.headers.get("x-adt-timestamp") ?? "";
  const nonce = request.headers.get("x-adt-nonce") ?? "";
  if (!secret || secret.length < 32 || !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 60_000 ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return reject(401);
  let body: string;
  try { body = await readBoundedText(request, OLLAMA_RELAY_MAX_BYTES); } catch { return reject(400); }
  const headers = await signedHeaders(secret, "POST", OLLAMA_RELAY_RUNTIME, body, nonce, timestamp);
  if (!constantTimeEqual(headers["x-adt-signature"], request.headers.get("x-adt-signature")) ||
      !constantTimeEqual(headers["x-adt-content-sha256"], request.headers.get("x-adt-content-sha256"))) return reject(401);
  let command: ReturnType<typeof relayRequest.parse>;
  try { command = relayRequest.parse(JSON.parse(body)); } catch { return reject(400); }
  const stub = bridgeStub(env, command.binding.id);
  if (!stub) return reject(503);
  return stub.fetch("https://ollama-relay.internal/runtime", { method: "POST", body: JSON.stringify({ nonce, command }) });
}
