"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { connectLocalOllama, disconnectLocalOllama, localOllamaRelayStatus, localOllamaState,
  restoreLocalOllama, serverOllamaState, subscribeOllama } from "@/lib/ollama-browser-client";

export function useLocalOllama() {
  return useSyncExternalStore(subscribeOllama, localOllamaState, serverOllamaState);
}

export function RestoreLocalOllama() {
  useEffect(restoreLocalOllama, []);
  return null;
}

export function LocalOllamaRunStatus({ runId, active }: { runId: string; active: boolean }) {
  const state = useLocalOllama();
  const [status, setStatus] = useState<{ id: string; connected: boolean; waiting: boolean } | null>();
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const check = () => void localOllamaRelayStatus(runId).then(value => {
      if (!stopped) setStatus(value);
      if (value === null) clearInterval(timer);
    }, () => { /* The next authorised Run refresh can retry. */ });
    check();
    const timer = setInterval(check, 5_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [active, runId]);
  if (!active || !status) return null;
  const text = status.waiting ? "Waiting for local model" : status.connected
    ? state.id === status.id ? "Local Ollama connected in this tab" : "Local Ollama connected in the launching tab"
    : "Local Ollama disconnected from the launching tab";
  return <p className="text-sm" role="status">{text}</p>;
}

export function LocalOllamaBridge({ compact = false }: { compact?: boolean }) {
  const state = useLocalOllama();
  const [port, setPort] = useState("11434");
  const busy = state.status === "connecting" || state.status === "reconnecting";
  const connected = state.status === "connected";
  const status = state.status[0].toUpperCase() + state.status.slice(1);
  const controls = <div className="grid gap-2 text-sm">
    <p role="status">Local Ollama · {status}</p>
    {state.issue && <p role="alert">{state.issue}</p>}
    <p>The model runs on this computer. ADT relays inference through Cloudflare. Keep this tab open and the computer awake during a Run.</p>
    <p>Start Ollama with this ADT origin in <code>OLLAMA_ORIGINS</code>, then allow Local Network Access if your browser asks.</p>
    {!busy && !connected && <label>Local Ollama port<input className="adt-field" type="number" min={1} max={65535}
      value={port} onChange={event => setPort(event.target.value)} /></label>}
    <div>
      {busy || connected ? <button className="adt-button adt-button-secondary" type="button" onClick={disconnectLocalOllama}>Disconnect</button>
        : <button className="adt-button adt-button-secondary" type="button"
          disabled={!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535}
          onClick={() => void connectLocalOllama(Number(port))}>Connect local Ollama</button>}
    </div>
  </div>;
  return compact ? <details className="text-sm"><summary>Local Ollama{connected ? " · Connected" : ""}</summary>{controls}</details> : controls;
}
