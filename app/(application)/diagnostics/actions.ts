"use server";

import { requireDiagnosticsAccess } from "@/lib/auth";
import { collectEssentialRunnerDiagnostics } from "@/lib/codex-runner-diagnostics";
import { observe } from "@/lib/diagnostic-observations";
import { startRuntimeReadiness } from "@/lib/diagnostic-readiness";
import { getRuntimeCodexRunnerClient } from "@/lib/workflow-services";
import { generateRepositoryDiagnostics, observeRuntimeDiagnosticAuthority, startRepositoryDiagnostics } from "@/lib/repository-diagnostics";

export async function refreshRepositoryObservation(catalogueAlreadyRefreshed = false) {
  const session = await requireDiagnosticsAccess();
  return observe(async () => {
    if (catalogueAlreadyRefreshed) return generateRepositoryDiagnostics(session);
    const repository = startRepositoryDiagnostics(session, { refreshCatalogue: true, retryCatalogue: true });
    const [report] = await Promise.all([repository.report, repository.authentication]);
    return report;
  });
}

export async function refreshRuntimeObservation() {
  const session = await requireDiagnosticsAccess();
  return startRuntimeReadiness(observeRuntimeDiagnosticAuthority(session)).combined;
}

export async function refreshRunnerObservation() {
  const session = await requireDiagnosticsAccess();
  return observe(() => collectEssentialRunnerDiagnostics({ clientFactory: () => getRuntimeCodexRunnerClient(session.repositoryAuthorization.repositoryId!) }));
}
