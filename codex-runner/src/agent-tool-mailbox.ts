import { createHash } from "node:crypto";
import { SafeError } from "./errors.js";
import type { CodexToolCall, CodexToolResult } from "./agent-resources-contract.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class CodexToolMailbox {
  private readonly calls = new Map<string, {
    call: CodexToolCall; fingerprint: string; result?: CodexToolResult; promise: Promise<CodexToolResult>;
    resolve: (result: CodexToolResult) => void;
  }>();
  private closed = false;

  propose(call: CodexToolCall) {
    const existing = this.calls.get(call.callId);
    if (existing && existing.fingerprint === hash(call)) return existing.promise;
    if (existing || this.closed || this.calls.size >= 128)
      return Promise.resolve({ ...call, text: "ADT denied this invocation.", success: false });
    let resolve!: (result: CodexToolResult) => void;
    const promise = new Promise<CodexToolResult>(done => { resolve = done; });
    this.calls.set(call.callId, { call, fingerprint: hash(call), promise, resolve });
    return promise;
  }

  pending() {
    if (this.closed) return null;
    return [...this.calls.values()].find(entry => !entry.result)?.call ?? null;
  }

  settle(result: CodexToolResult) {
    const entry = this.calls.get(result.callId);
    if (!entry || entry.call.threadId !== result.threadId || entry.call.turnId !== result.turnId)
      throw new SafeError("tool_call_unavailable", 409);
    if (entry.result && hash(entry.result) === hash(result)) return;
    if (this.closed || entry.result || this.pending()?.callId !== result.callId)
      throw new SafeError("tool_call_unavailable", 409);
    entry.result = result;
    entry.resolve(result);
  }

  close() {
    this.closed = true;
    for (const entry of this.calls.values()) {
      if (!entry.result) entry.resolve({ ...entry.call, text: "The Codex execution was interrupted.", success: false });
    }
  }
}
