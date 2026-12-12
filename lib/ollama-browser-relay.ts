import { DurableObject } from "cloudflare:workers";
import {
  OLLAMA_BRIDGE_LEASE_MS, OLLAMA_MAX_DURATION_MS, OLLAMA_RECONNECT_MS, OLLAMA_RELAY_BODY_BYTES,
  OLLAMA_RELAY_MAX_BYTES, OLLAMA_RELAY_PROTOCOL, OLLAMA_RESULT_RETENTION_MS, relayBrowserMessage, relayJson, relayRequest,
  type BrowserOllamaBinding, type RelayRequest,
} from "../adt-runtime/src/ollama-browser-contract.ts";
import { readBoundedText } from "./bounded-json.ts";
import { constantTimeEqual, noStoreHeaders } from "./auth-core.ts";

export type BridgeOwner = { actorId: number; repositoryId: number; session: string };
type Bridge = BridgeOwner & { secret: string; ticket?: string; ticketUntil: number; generation?: string;
  leaseUntil: number; authorizedUntil?: number; models?: string[]; revoked?: true };
type Operation = { id: string; runId: string; deadline: number; waitUntil: number; fingerprint: string;
  generation?: string; state: "waiting" | "sent" | "accepted" | "complete" | "collected" | "acknowledged" | "not_dispatched" | "uncertain" | "cancelled";
  result?: unknown; resultUntil?: number; receipt?: string };
type Run = { models: string[]; expires: number; cancelled?: boolean };

const maxActive = 4;
const operationRetentionMs = 30 * 60_000;
const nonceRetentionMs = 3 * 60_000;
const bridgeRetentionMs = 12 * 60 * 60_000;
const ephemeral = { headers: noStoreHeaders };
const reply = (state: string) => Response.json({ state }, ephemeral);
const sameOwner = (a: BridgeOwner, b: BridgeOwner) =>
  a.actorId === b.actorId && a.repositoryId === b.repositoryId && constantTimeEqual(a.session, b.session);
const sameBinding = (bridge: BridgeOwner, binding: BrowserOllamaBinding) =>
  bridge.actorId === binding.actorId && bridge.repositoryId === binding.repositoryId;
const isActive = (state: Operation["state"]) => ["waiting", "sent", "accepted", "complete"].includes(state);

async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Stores dispatch metadata and short-lived result handoffs. Request bodies only travel over the socket. */
export class OllamaBrowserRelay extends DurableObject<CloudflareEnv> {
  protected get resultRetentionMs() { return OLLAMA_RESULT_RETENTION_MS; }

  private async guard<T>(work: () => Promise<T>) {
    return this.ctx.blockConcurrencyWhile(work);
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === "/socket") return this.guard(() => this.upgrade(request));
    const value = JSON.parse(await readBoundedText(request, OLLAMA_RELAY_MAX_BYTES + 1024)) as Record<string, unknown>;
    return this.guard(async () => {
      const now = Date.now();
      const bridge = await this.ctx.storage.get<Bridge>("bridge");
      if (path === "/register") {
        const input = value as unknown as BridgeOwner & { secret: string; ticket: string; reconnect: boolean; authorizedUntil?: number };
        if (input.reconnect ? !bridge || bridge.revoked || !sameOwner(bridge, input) || !constantTimeEqual(bridge.secret, input.secret)
          : Boolean(bridge)) return reply("denied");
        await this.ctx.storage.put("bridge", {
          ...(bridge ?? {}), actorId: input.actorId, repositoryId: input.repositoryId, session: input.session,
          secret: input.secret, ticket: input.ticket, ticketUntil: now + 30_000, authorizedUntil: input.authorizedUntil, leaseUntil: bridge?.leaseUntil ?? now,
        } satisfies Bridge);
        await this.schedule(now);
        return reply("admitted");
      }
      if (!bridge) return reply("unavailable");
      if (path === "/run-status") {
        const { binding, runId } = value as unknown as { binding: BrowserOllamaBinding; runId: string };
        if (!sameBinding(bridge, binding) || !await this.ctx.storage.get("run:" + runId)) return reply("unavailable");
        const connected = Boolean(this.socket(bridge) && bridge.leaseUntil > now && bridge.models);
        const waiting = [...(await this.operations()).values()].some(op =>
          op.runId === runId && op.state === "waiting" && op.deadline > now && op.waitUntil > now);
        return Response.json({ connected, waiting }, ephemeral);
      }
      if (path === "/inspect" || path === "/renew" || path === "/disconnect") {
        const input = value as unknown as BridgeOwner & { secret: string; authorizedUntil?: number };
        if (!sameOwner(bridge, input) || !constantTimeEqual(bridge.secret, input.secret)) return reply("denied");
        if (path === "/disconnect") {
          const socket = this.socket(bridge);
          await this.drop(bridge, socket);
          await this.ctx.storage.put("bridge", { ...bridge, models: undefined, ticket: undefined,
            generation: undefined, leaseUntil: now, revoked: true });
          return reply("cancelled");
        }
        if (path === "/renew" && bridge.generation && this.socket(bridge) && bridge.leaseUntil > now) {
          bridge.leaseUntil = Math.min(now + OLLAMA_BRIDGE_LEASE_MS, input.authorizedUntil ?? Infinity);
          await this.ctx.storage.put("bridge", bridge);
        }
        const connected = Boolean(this.socket(bridge) && bridge.leaseUntil > now && bridge.models);
        const waiting = connected ? false : [...(await this.operations()).values()].some(op => op.state === "waiting");
        return Response.json({ connected, waiting, models: connected ? bridge.models : [] }, ephemeral);
      }
      if (path !== "/runtime") return reply("denied");
      const { nonce, command } = value as { nonce: string; command: unknown };
      const parsed = relayRequest.safeParse(command);
      if (!parsed.success || !sameBinding(bridge, parsed.data.binding) || typeof nonce !== "string") return reply("denied");
      const key = "nonce:" + nonce;
      if (await this.ctx.storage.get(key)) return reply("denied");
      await this.ctx.storage.put(key, now + nonceRetentionMs);
      await this.schedule(now);
      return this.runtime(parsed.data, bridge, now);
    });
  }

  private socket(bridge: Bridge) {
    return bridge.generation ? this.ctx.getWebSockets(bridge.generation).find(socket => socket.readyState === WebSocket.OPEN) : undefined;
  }

  private async upgrade(request: Request) {
    const bridge = await this.ctx.storage.get<Bridge>("bridge");
    const now = Date.now();
    if (!bridge?.ticket || bridge.revoked || bridge.ticketUntil <= now || (bridge.authorizedUntil ?? Infinity) <= now ||
        !constantTimeEqual(bridge.session, request.headers.get("x-adt-bridge-session") ?? "") ||
        String(bridge.actorId) !== request.headers.get("x-adt-bridge-actor") ||
        String(bridge.repositoryId) !== request.headers.get("x-adt-bridge-repository") ||
        !constantTimeEqual(bridge.ticket, request.headers.get("x-adt-bridge-ticket") ?? "")) return new Response(null, { status: 403 });
    await this.drop(bridge, this.socket(bridge));
    const generation = crypto.randomUUID();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [generation]);
    await this.ctx.storage.put("bridge", { ...bridge, generation, ticket: undefined, models: undefined,
      leaseUntil: Math.min(now + OLLAMA_BRIDGE_LEASE_MS, bridge.authorizedUntil ?? Infinity) });
    await this.schedule(now);
    return new Response(null, { status: 101, webSocket: client,
      headers: { "Sec-WebSocket-Protocol": OLLAMA_RELAY_PROTOCOL } });
  }

  private expired(op: Operation, now: number) {
    return (op.state === "complete" ? op.resultUntil ?? op.deadline : op.deadline) <= now;
  }

  private operations() { return this.ctx.storage.list<Operation>({ prefix: "operation:" }); }
  private put(op: Operation) { return this.ctx.storage.put("operation:" + op.id, op); }
  private async schedule(now: number) {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(now + 15_000);
  }

  private async drop(bridge: Bridge, socket?: WebSocket) {
    if (!bridge.generation) return;
    for (const op of (await this.operations()).values()) {
      if (op.generation !== bridge.generation) continue;
      if (op.state === "sent") await this.put({ ...op, generation: undefined,
        state: Math.min(op.waitUntil, op.deadline) > Date.now() ? "waiting" : "not_dispatched" });
      if (op.state === "accepted") await this.put({ ...op, state: "uncertain" });
    }
    try { socket?.close(1000, "Local Ollama disconnected"); } catch { /* peer already closed */ }
  }

  private async activeSession(bridge: BridgeOwner, now: number) {
    const row = await this.env.AUTH_SESSIONS_DB.prepare(
      "SELECT 1 AS active FROM auth_sessions WHERE id=? AND github_id=? AND repository_id=? AND revoked_at IS NULL AND expires_at>? AND authorization_state='authorized'",
    ).bind(bridge.session, bridge.actorId, bridge.repositoryId, now).first<{ active: number }>();
    return row?.active === 1;
  }

  private async runtime(command: RelayRequest, bridge: Bridge, now: number) {
    const socket = bridge.leaseUntil > now && this.socket(bridge);
    const ready = socket && bridge.models;
    const runKey = "run:" + command.runId;
    const run = await this.ctx.storage.get<Run>(runKey);
    if (command.action === "admit") {
      if (!ready || !await this.activeSession(bridge, now)) return reply("unavailable");
      if (command.models.some(model => !ready.includes(model))) return reply("model_unavailable");
      if (run && (run.cancelled || JSON.stringify(run.models) !== JSON.stringify(command.models))) return reply("denied");
      if (!run) {
        if ((await this.ctx.storage.list({ prefix: "run:", limit: 256 })).size >= 256) return reply("full");
        await this.ctx.storage.put(runKey, { models: command.models, expires: now + bridgeRetentionMs });
      }
      return reply("admitted");
    }
    if (!run || run.expires <= now) return reply("unknown");
    if (command.action === "cancel") {
      await this.ctx.storage.put(runKey, { ...run, cancelled: true });
      for (const op of (await this.operations()).values()) if (op.runId === command.runId && isActive(op.state)) {
        await this.put({ ...op, state: "cancelled", result: undefined, receipt: undefined });
        if (socket && op.generation === bridge.generation) {
          try { socket.send(relayJson({ type: "cancel", id: op.id, generation: op.generation })); } catch { /* already disconnected */ }
        }
      }
      return reply("cancelled");
    }
    if (run.cancelled) return reply("cancelled");
    const op = await this.ctx.storage.get<Operation>("operation:" + command.id);
    if (op && op.runId !== command.runId) return reply("denied");
    if (op && (op.state === "sent" || op.state === "accepted") && (!socket || op.generation !== bridge.generation)) {
      const state = op.state === "accepted" ? "uncertain" :
        Math.min(op.waitUntil, op.deadline) > now ? "waiting" : "not_dispatched";
      await this.put({ ...op, state, generation: undefined });
      return reply(state);
    }
    if (op && isActive(op.state) && (this.expired(op, now) || op.state === "waiting" && op.waitUntil <= now)) {
      const state = op.state === "accepted" || op.state === "complete" ? "uncertain" : "not_dispatched";
      await this.put({ ...op, state, result: undefined, receipt: undefined });
      return reply(state);
    }
    if (command.action === "ack-result") {
      if (!op || !constantTimeEqual(op.receipt, command.receipt)) return reply("denied");
      if (op.state === "acknowledged") return reply("acknowledged");
      if (op.state !== "complete") return reply("denied");
      await this.put({ ...op, result: undefined, state: "acknowledged" });
      return reply("acknowledged");
    }
    if (command.action === "read-result" && op?.state === "complete") {
      // A result saved just before a Worker upgrade can still be held by this
      // object. Issue its receipt before exposing it to the new protocol.
      const receipt = op.receipt ?? crypto.randomUUID();
      if (!op.receipt) await this.put({ ...op, receipt });
      return Response.json({ state: "result", receipt, result: op.result }, ephemeral);
    }
    if (command.action !== "submit") return reply(op?.state === "collected" ? "uncertain" : op?.state ?? "unknown");

    if (command.startedAt > now + 5_000 || command.deadline <= now ||
        command.deadline - command.startedAt > OLLAMA_MAX_DURATION_MS + OLLAMA_RECONNECT_MS) return reply("not_dispatched");
    if (command.request.operation === "tags" || !run.models.includes(command.request.body.model)) return reply("denied");
    const fingerprint = await digest(relayJson([command.startedAt, command.deadline, command.request], OLLAMA_RELAY_BODY_BYTES));
    if (op && op.fingerprint !== fingerprint) return reply("denied");
    if (op && op.state !== "waiting") return reply(op.state === "collected" ? "uncertain" : op.state);
    if (!op) {
      const operations = await this.operations();
      if (operations.size >= 512 || [...operations.values()].filter(item => isActive(item.state)).length >= maxActive) return reply("full");
    }
    const waitUntil = command.startedAt + OLLAMA_RECONNECT_MS;
    const operation: Operation = op ?? { id: command.id, runId: command.runId, state: "waiting",
      fingerprint, deadline: command.deadline, waitUntil };
    if (waitUntil <= now) { await this.put({ ...operation, state: "not_dispatched" }); return reply("not_dispatched"); }
    if (!socket || !ready) { await this.put(operation); return reply("waiting"); }
    if (!await this.activeSession(bridge, now)) return reply("not_dispatched");
    if (!ready.includes(command.request.body.model)) return reply("model_unavailable");
    const generation = bridge.generation!;
    await this.put({ ...operation, generation, state: "sent" });
    try { socket.send(relayJson({ type: "dispatch", id: command.id, generation,
      request: command.request, deadline: command.deadline })); }
    catch { await this.put({ ...operation, state: "not_dispatched" }); return reply("not_dispatched"); }
    return reply("sent");
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > OLLAMA_RELAY_MAX_BYTES) {
      socket.close(1009, "Invalid local model message");
      return;
    }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { socket.close(1008, "Invalid local model message"); return; }
    const parsed = relayBrowserMessage.safeParse(value);
    if (!parsed.success) { socket.close(1008, "Invalid local model message"); return; }
    await this.guard(async () => {
      const bridge = await this.ctx.storage.get<Bridge>("bridge");
      if (!bridge?.generation || !this.ctx.getTags(socket).includes(bridge.generation) || bridge.leaseUntil <= Date.now()) return;
      const message = parsed.data;
      if (message.type === "ready") {
        await this.ctx.storage.put("bridge", { ...bridge, models: [...new Set(message.models)] });
        socket.send(relayJson({ type: "ready" }));
        return;
      }
      if (message.generation !== bridge.generation) return;
      const op = await this.ctx.storage.get<Operation>("operation:" + message.id);
      if (!op || op.generation !== message.generation || op.deadline <= Date.now()) return;
      if (message.type === "accept" && op.state === "sent") {
        await this.put({ ...op, state: "accepted" });
        try { socket.send(relayJson({ type: "execute", id: op.id, generation: op.generation })); }
        catch { await this.put({ ...op, state: "uncertain" }); }
      }
      if (message.type === "result" && op.state === "accepted") {
        await this.put({ ...op, state: "complete", result: message.result, receipt: crypto.randomUUID(), resultUntil: Date.now() + this.resultRetentionMs });
      }
    });
  }

  async webSocketClose(socket: WebSocket) {
    await this.guard(async () => {
      const bridge = await this.ctx.storage.get<Bridge>("bridge");
      if (bridge?.generation && this.ctx.getTags(socket).includes(bridge.generation)) {
        await this.drop(bridge);
        await this.ctx.storage.put("bridge", { ...bridge, generation: undefined, models: undefined });
      }
    });
  }
  webSocketError(socket: WebSocket) { return this.webSocketClose(socket); }

  async alarm() {
    await this.guard(async () => {
      const now = Date.now();
      const bridge = await this.ctx.storage.get<Bridge>("bridge");
      if (!bridge) return;
      if (now - Math.max(bridge.leaseUntil, bridge.ticketUntil) > bridgeRetentionMs) {
        await this.ctx.storage.deleteAll();
        return;
      }
      if (bridge.generation && bridge.leaseUntil <= now) {
        await this.drop(bridge, this.socket(bridge));
        await this.ctx.storage.put("bridge", { ...bridge, generation: undefined, models: undefined });
      }
      const stale: string[] = [];
      for (const [key, expiry] of await this.ctx.storage.list<number>({ prefix: "nonce:" })) if (expiry <= now) stale.push(key);
      for (const [key, run] of await this.ctx.storage.list<Run>({ prefix: "run:" })) if (run.expires <= now) stale.push(key);
      for (const [key, op] of await this.operations()) {
        if (op.deadline + operationRetentionMs <= now) stale.push(key);
        else if (isActive(op.state) && (this.expired(op, now) || op.state === "waiting" && op.waitUntil <= now)) {
          await this.put({ ...op, result: undefined, receipt: undefined,
            state: op.state === "accepted" || op.state === "complete" ? "uncertain" : "not_dispatched" });
        }
      }
      for (let offset = 0; offset < stale.length; offset += 128) await this.ctx.storage.delete(stale.slice(offset, offset + 128));
      await this.ctx.storage.setAlarm(now + (bridge.generation || stale.length ? 15_000 : 60_000));
    });
  }
}
