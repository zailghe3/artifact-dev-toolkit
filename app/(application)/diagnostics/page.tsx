import { FileStorageDiagnostics } from "@/components/FileStorageDiagnostics";
import { hasToolRole } from "@/lib/agent-tool-roles";
import { Suspense } from "react";
import { headers } from "next/headers";
import { ArtifactValidationProvider } from "@/components/ArtifactValidationAction";
import { DiagnosticCopyAction, DiagnosticReportsProvider } from "@/components/DiagnosticCopyActions";
import {
  ArtifactCataloguePending, ArtifactLibraryDomain, AuthenticationDomain, ControlPlaneDomain, DiagnosticDomainFrame,
  DiagnosticsOverall, DiagnosticsOverallPanel, RunnerDomain, RuntimeDomain, RuntimeInfrastructurePending,
} from "@/components/DiagnosticsDomains";
import { DiagnosticsMaintenanceProvider, MaintenanceDuePanel } from "@/components/DiagnosticsMaintenance";
import { DiagnosticsObservations } from "@/components/DiagnosticsObservations";
import { KnowledgeIndexStatusPanel } from "@/components/KnowledgeIndexStatus";
import { PageHeader } from "@/components/Ui";
import { requireDiagnosticsAccess } from "@/lib/auth";
import { codexRunnerAttemptDigest, parseWorkflowAttemptCoordinates } from "@/lib/codex-runner-correlation";
import { collectEssentialRunnerDiagnostics } from "@/lib/codex-runner-diagnostics";
import { getDeploymentMetadata } from "@/lib/deployment-metadata.server";
import { observe } from "@/lib/diagnostic-observations";
import { observeDiagnosticFreshness, startRuntimeReadiness } from "@/lib/diagnostic-readiness";
import { diagnosticDomainTitles, type DomainKey } from "@/lib/operational-diagnostics";
import { startRepositoryDiagnostics } from "@/lib/repository-diagnostics";
import { getRuntimeCodexRunnerClient } from "@/lib/workflow-services";

export const dynamic = "force-dynamic";

function PendingDomain({ id }: { id: DomainKey }) {
  return (
    <DiagnosticDomainFrame id={id} state="pending">
      <p role="status" className="text-muted-foreground">Checking {diagnosticDomainTitles[id]}…</p>
    </DiagnosticDomainFrame>
  );
}

export default async function DiagnosticsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const request = await headers();
  if (request.has("next-router-prefetch") || request.has("next-router-segment-prefetch") ||
    /\bprefetch\b/i.test(request.get("sec-purpose") ?? request.get("purpose") ?? "")) return null;
  const session = await requireDiagnosticsAccess();
  const deploymentMetadata = getDeploymentMetadata();
  const query = await searchParams;
  const coordinates = parseWorkflowAttemptCoordinates(query);
  const expectedDigest = coordinates ? codexRunnerAttemptDigest(coordinates) : undefined;
  const observedAt = new Date().toISOString();
  const repository = startRepositoryDiagnostics(session, { refreshCatalogue: true });
  const runtime = startRuntimeReadiness(repository.executionAccess);
  const authentication = observe(() => repository.authentication);
  const observations = {
    repository: observe(() => repository.report),
    runtime: runtime.combined,
    runner: observe(() => collectEssentialRunnerDiagnostics({ clientFactory: () => getRuntimeCodexRunnerClient(session.repositoryAuthorization.repositoryId!) })),
  };
  const freshness = observeDiagnosticFreshness(deploymentMetadata?.commitSha,
    runtime.infrastructure.then(value => value.value), observations.runner.then(value => value.value));

  return (
    <DiagnosticsMaintenanceProvider>
      <DiagnosticsObservations key={observedAt}>
        <DiagnosticReportsProvider>
        <ArtifactValidationProvider>
        <PageHeader title="Diagnostics & maintenance" description="Check the application, artifact repository, and services that run your workflows." action={<DiagnosticCopyAction />} />
        <nav aria-label="Diagnostic domains" className="mb-5 flex flex-wrap gap-2">
          {Object.entries(diagnosticDomainTitles).map(([id, title]) => (
            <a className="adt-button adt-button-secondary" href={`#${id}`} key={id}>{title}</a>
          ))}
          <a className="adt-button adt-button-secondary" href="#knowledge-index">Knowledge retrieval</a>
          <a className="adt-button adt-button-secondary" href="#object-storage">Object storage</a>
          <a className="adt-button adt-button-secondary" href="#maintenance">Maintenance</a>
        </nav>
        <div className="grid gap-4">
          <Suspense fallback={<DiagnosticsOverallPanel pending={3} />}>
            <DiagnosticsOverall observations={observations} authentication={authentication} deploymentConfigured={!!deploymentMetadata} />
          </Suspense>
          <Suspense fallback={<PendingDomain id="authentication-access" />}>
            <AuthenticationDomain initial={authentication} />
          </Suspense>
          <Suspense fallback={
            <Suspense fallback={<PendingDomain id="artifact-library" />}>
              <ArtifactCataloguePending started={repository.catalogueRefreshStarted} />
            </Suspense>
          }>
            <ArtifactLibraryDomain initial={observations.repository} />
          </Suspense>
          <ControlPlaneDomain deployment={deploymentMetadata} observedAt={observedAt} freshness={freshness} />
          <Suspense fallback={
            <Suspense fallback={<PendingDomain id="adt-runtime" />}>
              <RuntimeInfrastructurePending initial={runtime.infrastructure} />
            </Suspense>
          }>
            <RuntimeDomain initial={observations.runtime} />
          </Suspense>
          <Suspense fallback={<PendingDomain id="codex-runner" />}>
            <RunnerDomain initial={observations.runner} expectedDigest={expectedDigest} />
          </Suspense>
          <KnowledgeIndexStatusPanel diagnostics />
          <FileStorageDiagnostics operator={hasToolRole(session.login, "operator")} />
          <Suspense fallback={<MaintenanceDuePanel />}>
            <MaintenanceDuePanel initial={freshness} />
          </Suspense>
        </div>
        </ArtifactValidationProvider>
        </DiagnosticReportsProvider>
      </DiagnosticsObservations>
    </DiagnosticsMaintenanceProvider>
  );
}
