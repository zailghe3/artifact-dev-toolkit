"use client";

import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import {
  buildDiagnosticsPageReport, buildDiagnosticsSectionSummary,
  type DiagnosticEvidence, type DiagnosticEvidenceKey, type DiagnosticSectionId,
} from "@/lib/diagnostic-reports";
import type { DiagnosticAttention, DiagnosticSectionState, DiagnosticStatusPresentation } from "@/lib/diagnostics-presentation";
import { copyToClipboard } from "./CopyButton";
import { buttonStyles } from "./Ui";

type SectionStatus = {
  state: DiagnosticSectionState;
  badge: DiagnosticStatusPresentation;
  note?: string;
  attention?: DiagnosticAttention;
};

const initialStatuses: ReadonlyMap<DiagnosticSectionId, SectionStatus> = new Map();
const getServerStatuses = () => initialStatuses;

function createRegistry() {
  let statuses = initialStatuses;
  const owners = new Map<DiagnosticSectionId, symbol>();
  const listeners = new Set<() => void>();
  const observations = new Map<DiagnosticEvidenceKey, DiagnosticEvidence>();
  // The report keeps its existing vocabulary. Only the overview subscribes to presentation changes.
  const reportStatuses = () => new Map(Array.from(statuses, ([id, { state }]) =>
    [id, state === "refreshing" || state === "refresh-result-pending" ? "pending" : state]));
  return {
    observations,
    getStatuses: () => statuses,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setStatus(section: DiagnosticSectionId, owner: symbol, status: SectionStatus) {
      owners.set(section, owner);
      statuses = new Map(statuses).set(section, status);
      listeners.forEach(listener => listener());
    },
    removeStatus(section: DiagnosticSectionId, owner: symbol) {
      if (owners.get(section) !== owner) return;
      owners.delete(section);
      const next = new Map(statuses);
      next.delete(section);
      statuses = next;
      listeners.forEach(listener => listener());
    },
    report: (section?: DiagnosticSectionId) => buildDiagnosticsPageReport(reportStatuses(), observations, section),
    summary: (section: DiagnosticSectionId) => buildDiagnosticsSectionSummary(reportStatuses(), observations, section),
  };
}

const Context = createContext<ReturnType<typeof createRegistry> | null>(null);

export function DiagnosticReportsProvider({ children }: { children: React.ReactNode }) {
  const [registry] = useState(createRegistry);
  return <Context.Provider value={registry}>{children}</Context.Provider>;
}

function publish<K, V>(entries: Map<K, V> | undefined, key: K, value: V) {
  entries?.set(key, value);
  return () => { if (entries?.get(key) === value) entries?.delete(key); };
}

export function useDiagnosticSectionStatus(section: DiagnosticSectionId, state: DiagnosticSectionState,
  { label, tone }: DiagnosticStatusPresentation, note?: string, attention?: DiagnosticAttention) {
  const registry = useContext(Context);
  const [owner] = useState(() => Symbol(section));
  const { message, target } = attention ?? {};
  useLayoutEffect(() => () => registry?.removeStatus(section, owner), [registry, section, owner]);
  useLayoutEffect(() => {
    registry?.setStatus(section, owner, { state, badge: { label, tone }, note, attention: message ? { message, target } : undefined });
  }, [registry, section, owner, state, label, tone, note, message, target]);
}

export function useDiagnosticSectionStatuses() {
  const registry = useContext(Context);
  if (!registry) throw new Error("Missing diagnostic reports provider");
  return useSyncExternalStore(registry.subscribe, registry.getStatuses, getServerStatuses);
}

export function useDiagnosticEvidence(key: DiagnosticEvidenceKey, evidence: DiagnosticEvidence) {
  const registry = useContext(Context);
  useLayoutEffect(() => publish(registry?.observations, key, evidence), [registry, key, evidence]);
}

export function DiagnosticCopyAction({ section, summary = false }: { section?: DiagnosticSectionId; summary?: boolean }) {
  const registry = useContext(Context);
  const [message, setMessage] = useState("");
  if (!registry) return null;

  async function copy() {
    if (!registry) return;
    setMessage("");
    try {
      const text = summary && section ? registry.summary(section) : registry.report(section);
      await copyToClipboard(text);
      setMessage(summary ? "Summary copied." : "Technical details copied.");
    } catch {
      setMessage("Could not copy diagnostics. Check clipboard permission and try again.");
    }
  }

  const label = summary ? "Copy summary" : section ? "Copy technical details" : "Copy all technical details";
  return <div className="relative">
    <button type="button" className={section ? buttonStyles.secondary : buttonStyles.primary} onClick={() => void copy()}>{label}</button>
    <span role="status" aria-live="polite" className={message ? "block max-w-64 pt-1 text-xs text-muted-foreground" : "sr-only"}>{message}</span>
  </div>;
}
