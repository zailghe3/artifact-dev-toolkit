"use client";

import { createContext, useContext, useLayoutEffect, useState } from "react";
import {
  buildDiagnosticsPageReport, buildDiagnosticsSectionSummary,
  type DiagnosticEvidence, type DiagnosticEvidenceKey, type DiagnosticSectionId,
} from "@/lib/diagnostic-reports";
import { copyToClipboard } from "./CopyButton";
import { buttonStyles } from "./Ui";

function createRegistry() {
  const statuses = new Map<DiagnosticSectionId, string>();
  const observations = new Map<DiagnosticEvidenceKey, DiagnosticEvidence>();
  return {
    statuses, observations,
    report: (section?: DiagnosticSectionId) => buildDiagnosticsPageReport(statuses, observations, section),
    summary: (section: DiagnosticSectionId) => buildDiagnosticsSectionSummary(statuses, observations, section),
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

export function useDiagnosticSectionStatus(section: DiagnosticSectionId, status: string) {
  const registry = useContext(Context);
  useLayoutEffect(() => publish(registry?.statuses, section, status), [registry, section, status]);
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
