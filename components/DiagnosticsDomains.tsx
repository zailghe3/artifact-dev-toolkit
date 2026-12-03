"use client";

import { Suspense, use } from "react";
import { ADTRuntimeExecutionPathDiagnostic } from "./ADTRuntimeExecutionPathDiagnostic";
import { useArtifactValidationAction, useArtifactValidationDomains, useArtifactValidationPending } from "./ArtifactValidationAction";
import { ApplicationControlPlaneDiagnostics } from "./ApplicationControlPlaneDiagnostics";
import { CatalogueRefreshControls } from "./CatalogueRefresh";
import { CodexRunnerOperationalStatus } from "./CodexRunnerOperationalStatus";
import { DiagnosticCopyAction, useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticActions, DiagnosticDetails, DiagnosticFields, DiagnosticSection } from "./DiagnosticSection";
import { DiagnosticStatusBadge } from "./DiagnosticStatusBadge";
import { ObservationFreshness, ObservationRefresh, reportObservation, useAuthenticationObservation, useDiagnosticObservation, useRunnerControl } from "./DiagnosticsObservations";
import { LocalizedTime } from "./LocalizedTime";
import type { ADTRuntimeDiagnostic } from "@/lib/adt-runtime-client";
import { EXPECTED_RUNNER_RELEASE } from "@/lib/codex-runner-release";
import { getDeploymentDisplayModel, type DeploymentMetadata } from "@/lib/deployment-metadata";
import { diagnosticEvidence, diagnosticFailure } from "@/lib/diagnostic-reports";
import { catalogueRefreshAvailability } from "@/lib/diagnostics-model";
import { cacheStatusPresentation, configurationStatusPresentation, diagnosticBadges, revisionStatusPresentation,
  type DiagnosticAttention, type DiagnosticSectionState } from "@/lib/diagnostics-presentation";
import type { DiagnosticObservations, Observation } from "@/lib/diagnostic-observations";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import type { InfrastructureFreshnessSnapshot } from "@/lib/infrastructure-freshness";
import {
  artifactLibraryDiagnosticDomain, authenticationDiagnosticDomain, controlPlaneDiagnosticDomain, diagnosticDomainTitles,
  operationalContributors, operationalOverall, runnerDiagnosticDomain, runtimeDiagnosticDomain, runtimeDiagnosticChecks,
  type DiagnosticCheck, type DiagnosticDomain, type DomainKey,
} from "@/lib/operational-diagnostics";
import type { RepositoryAuthenticationDiagnostics } from "@/lib/repository-diagnostics";

const descriptions: Record<DomainKey, string> = {
  "authentication-access": "Session, repository authorization, GitHub App installation, and effective permissions.",
  "artifact-library": "Repository revision, catalogue cache, and content validation.",
  "application-control-plane": "Deployment identity and infrastructure freshness.",
  "adt-runtime": "Infrastructure and execution readiness for Workflows.",
  "codex-runner": "Readiness, compatibility, authentication, and execution controls.",
};

function Checks({ checks }: { checks: DiagnosticCheck[] }) {
  return <div className="grid gap-2 sm:grid-cols-2">
    {checks.map(check => <div id={check.id} key={check.id} tabIndex={-1} className="min-w-0 wrap-anywhere">
      <p className="flex flex-wrap items-center gap-2"><strong>{check.label}</strong><DiagnosticStatusBadge presentation={check.status} /></p>
      {check.value && <p>{check.value}</p>}
      {check.status.description && <p className="text-xs text-muted-foreground">{check.status.description}</p>}
      {check.guidance && <p>{check.guidance}</p>}
    </div>)}
  </div>;
}

function domainAttention(domain: DiagnosticDomain, state: DiagnosticSectionState, fallback?: string): DiagnosticAttention | undefined {
  if (state !== "failed" && state !== "degraded") return;
  const checks = domain.checks.filter(check => check.contributes !== false && check.status.label !== "Historical failure");
  const check = checks.find(check => check.status.tone === "negative") ?? checks.find(check => check.status.tone === "warning");
  if (check) {
    const target = check.id === "artifact-validation" && check.status.tone === "negative" ? "artifact-validation-result" : check.id;
    return { message: `${check.label} ${check.status.label.toLowerCase()}.`, target: fallback ?? target };
  }
}

export function DiagnosticDomainFrame({ id, state, freshness, attention, note, children }: {
  id: DomainKey;
  state: DiagnosticSectionState;
  freshness?: React.ReactNode;
  attention?: DiagnosticAttention;
  note?: string;
  children: React.ReactNode;
}) {
  return <DiagnosticSection id={id} state={state} description={descriptions[id]} freshness={freshness} attention={attention} note={note}>
    {children}
  </DiagnosticSection>;
}

export function DiagnosticsOverallPanel({ domains = [], pending = 0, observedAt }: {
  domains?: DiagnosticDomain[]; pending?: number; observedAt?: string;
}) {
  const overall = operationalOverall(domains, pending);
  const { contributors, omittedCount } = operationalContributors(domains);
  const details = observedAt && {
    domains: domains.map(({ key, state }) => ({ domain: key, status: state })),
    contributors: contributors.flatMap(item => {
      const domain = domains.find(value => item.id.startsWith(`${value.key}-`));
      return domain ? [{ domain: domain.key, check: item.href.slice(1) }] : [];
    }),
    omittedCount,
  };
  useDiagnosticEvidence("overall", diagnosticEvidence(details || undefined, observedAt, { pending: overall.state === "pending" }));
  const scope = Object.values(diagnosticDomainTitles).join(", ");
  return <DiagnosticSection id="overall" state={overall.state} badge={overall.status}
    description={`Covers five core services: ${scope}.`}
    freshness={observedAt ? <>Latest contributing observation <LocalizedTime value={observedAt} />.</> : "Waiting for the core domains."}>
    <p className="font-medium">{overall.status.description}</p>
    {contributors.length > 0 && <div>
      <h3 className="text-sm font-semibold">Needs attention</h3>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {contributors.map(item => <li key={item.id}><a className="underline underline-offset-2" href={item.href}>{item.message}</a></li>)}
      </ul>
      {omittedCount > 0 && <p className="mt-1">And {omittedCount} more {omittedCount === 1 ? "check" : "checks"}.</p>}
    </div>}
  </DiagnosticSection>;
}

export function DiagnosticsOverall({ observations, authentication, deploymentConfigured }: {
  observations: DiagnosticObservations; authentication: Promise<Observation<RepositoryAuthenticationDiagnostics>>; deploymentConfigured: boolean;
}) {
  const repository = useDiagnosticObservation("repository", observations.repository);
  const runtime = useDiagnosticObservation("runtime", observations.runtime);
  const runner = useDiagnosticObservation("runner", observations.runner);
  const access = useAuthenticationObservation(authentication);
  const control = useRunnerControl(runner.original);
  const domains = useArtifactValidationDomains([
    authenticationDiagnosticDomain(access.result.value),
    artifactLibraryDiagnosticDomain(repository.result.value),
    controlPlaneDiagnosticDomain(deploymentConfigured),
    runtimeDiagnosticDomain(runtime.result.value ?? undefined),
    runnerDiagnosticDomain(withCurrentRunnerControl(runner.result.value, control.current)),
  ], repository.result.value?.repositoryRevision.value);
  const pending = [repository.pending, runtime.pending, runner.pending, control.action].filter(Boolean).length;
  const observedAt = [
    access.result.observedAt, repository.result.observedAt, runtime.result.observedAt,
    runtime.result.value?.executionPath?.observedAt, runner.result.observedAt, control.observedAt,
  ].filter(Boolean).sort().at(-1);
  return <DiagnosticsOverallPanel domains={domains} pending={pending} observedAt={observedAt} />;
}

function observationState<T>(observation: { result: Observation<T>; lastGood: Observation<T>; pending?: boolean }, fallback: DiagnosticDomain["state"]) {
  return observation.pending ? "refreshing" : observation.result !== observation.lastGood && observation.lastGood.value ? "stale" : fallback;
}

function appConfiguration(repository: RepositoryAuthenticationDiagnostics) {
  const states = ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"]
    .map(name => repository.configuration.authSecrets[name]);
  return states.includes("invalid") ? "invalid" : states.some(value => !value || value === "missing") ? "missing" : "configured";
}

export function AuthenticationDomain({ initial }: { initial: Promise<Observation<RepositoryAuthenticationDiagnostics>> }) {
  const observation = useAuthenticationObservation(initial);
  const repository = observation.lastGood.value;
  const domain = authenticationDiagnosticDomain(observation.result.value);
  function permission(value: boolean | "unknown") {
    return value === true ? "granted" : value === false ? "denied" : "unknown";
  }
  useDiagnosticEvidence("authentication", reportObservation(observation, value => ({
    repositoryMatch: value.authorization.repositoryMatches === true ? "match" : value.authorization.repositoryMatches === false ? "mismatch" : "unknown",
    authorization: value.authorization.liveState, installation: value.installation.state,
    contentsRead: permission(value.permissions.contentsRead.effective), contentsWrite: permission(value.permissions.contentsWrite.effective),
    appConfiguration: appConfiguration(value), sessionConfiguration: value.configuration.authSecrets.SESSION_SECRET ?? "missing",
    failure: value.authorization.executionDiagnostic, authorizationCheckedAt: value.authorization.lastCheckedAt,
    permissionsCheckedAt: value.permissions.checkedAt, repositoryIdVerified: value.authorization.repositoryIdPresent,
    installationIdVerified: value.authorization.installationIdPresent,
  }), repository?.generatedAt));
  const checks = repository ? authenticationDiagnosticDomain(repository).checks : domain.checks;
  const state = observationState(observation, domain.state);
  return <DiagnosticDomainFrame id={domain.key} state={state} attention={domainAttention(domain, state)}
    freshness={<ObservationFreshness state={observation} observedAt={repository?.generatedAt} />}>
    <h3 className="font-semibold">Repository access</h3>
    <Checks checks={checks.slice(0, 6)} />
    {repository?.authorization.executionDiagnostic && <p>{failureCauseLabel(repository.authorization.executionDiagnostic.cause)}
      {repository.authorization.executionDiagnostic.upstreamStatus !== undefined && ` (HTTP ${repository.authorization.executionDiagnostic.upstreamStatus})`}.</p>}
    {repository && <DiagnosticDetails title="Identity and configuration">
      <DiagnosticFields fields={[
        ["GitHub login", `@${repository.identity.login}`], ["GitHub ID", repository.identity.githubId],
        ["Repository ID", repository.installation.repositoryId ?? "Unknown"], ["Installation ID", repository.installation.installationId ?? "Unknown"],
      ]} />
      <Checks checks={checks.slice(6)} />
      <DiagnosticCopyAction section="authentication-access" summary />
    </DiagnosticDetails>}
  </DiagnosticDomainFrame>;
}

export function ArtifactCataloguePending({ started }: { started: Promise<boolean> }) {
  const refreshing = use(started);
  return <DiagnosticDomainFrame id="artifact-library" state={refreshing ? "refreshing" : "pending"}>
    <p role="status">{refreshing ? "Refreshing catalogue…" : "Checking repository and catalogue…"}</p>
  </DiagnosticDomainFrame>;
}

export function ArtifactLibraryDomain({ initial }: { initial: DiagnosticObservations["repository"] }) {
  const observation = useDiagnosticObservation("repository", initial);
  const current = observation.result.value;
  const repository = observation.lastGood.value;
  const refreshResultPending = current?.cache.refresh === "in_progress";
  const domain = artifactLibraryDiagnosticDomain(current);
  const observed = useArtifactValidationDomains([domain], current?.repositoryRevision.value)[0];
  const validating = useArtifactValidationPending();
  const validation = useArtifactValidationAction({
    initial: current?.validation, revision: current?.repositoryRevision.value, disabled: observation.pending || !current, observedAt: current?.generatedAt,
  });
  const availability = current ? catalogueRefreshAvailability(current) : { available: false as const, reason: "configuration_invalid" as const };
  useDiagnosticEvidence("catalogue", reportObservation({ ...observation, pending: observation.pending || refreshResultPending }, value => ({
    backend: value.configuration.backend, cacheBinding: value.configuration.cacheBinding,
    repositoryRevision: value.repositoryRevision.value, catalogue: value.cache.state,
    cacheRevision: value.cache.revision, cacheRevisionMatches: value.cache.currentRevisionMatches,
    snapshotIntegrity: value.cache.integrity, cacheRefresh: value.cache.refresh, cacheRefreshReason: value.cache.refreshReason,
    cacheRefreshedAt: value.cache.refreshedAt, artifactCount: value.cache.artifactCount,
    cacheDiagnostic: value.cache.cacheDiagnostic, refreshDiagnostic: value.cache.refreshDiagnostic,
  }), repository?.generatedAt));
  const state = validating ? "refreshing" : refreshResultPending ? "refresh-result-pending" : observationState(observation, observed.state);
  return <DiagnosticDomainFrame id={domain.key} state={state} attention={domainAttention(observed, state)}
    freshness={<ObservationFreshness state={observation} observedAt={repository?.generatedAt} />}>
    {repository ? <DiagnosticFields fields={[
      ["Repository", <code key="repository" id="artifact-repository" tabIndex={-1}>{repository.configuration.owner ?? "—"}/{repository.configuration.repository ?? "—"}</code>],
      ["Branch", repository.configuration.branch],
      ["Repository revision", <span key="repository-revision" id="repository-revision" tabIndex={-1}>{repository.repositoryRevision.value?.slice(0, 12) ?? <DiagnosticStatusBadge presentation={revisionStatusPresentation(repository.repositoryRevision.state)} />}</span>],
      [refreshResultPending || !current ? "Last observed catalogue" : "Catalogue health", <span key="cache" id="catalogue-cache" tabIndex={-1}><DiagnosticStatusBadge presentation={cacheStatusPresentation(repository.cache.state)} /></span>],
    ]} /> : <Checks checks={domain.checks} />}
    <DiagnosticActions>
      <ObservationRefresh pending={observation.pending} disabled={validating} label={refreshResultPending ? "Check refresh status" : "Refresh repository observation"}
        onRefresh={() => observation.refresh(refreshResultPending ? "observe" : "refresh")} />
      {validation.button}
    </DiagnosticActions>
    {repository && <DiagnosticActions title="Catalogue maintenance">
      <CatalogueRefreshControls availability={availability} disabled={observation.pending || validating} onRefreshed={() => observation.refresh("observe")} />
    </DiagnosticActions>}
    {validation.result}
    {repository && <DiagnosticDetails title="Repository and catalogue details">
      <DiagnosticFields fields={[
        ["Artifact root", <code key="root">{repository.configuration.artifactRoot}</code>], ["Backend", repository.configuration.backend],
        ["Cache binding", <span key="cache-binding" id="cache-binding" tabIndex={-1}><DiagnosticStatusBadge presentation={configurationStatusPresentation(repository.configuration.cacheBinding)} /></span>],
        ["Cached artifacts", repository.cache.artifactCount ?? "Unknown"],
        ["Cache age", repository.cache.ageSeconds === undefined ? "Unknown" : `${repository.cache.ageSeconds}s`],
        ["Cache revision", <code key="cache-revision">{repository.cache.revision ?? "Unknown"}</code>],
        ["Current revision match", repository.cache.currentRevisionMatches === true ? "Yes" : repository.cache.currentRevisionMatches === false ? "No" : "Unknown"],
      ]} />
      {repository.cache.integrity === "verified" && <p>Snapshot integrity verified.</p>}
      {repository.cache.integrity === "inspection_limited" && <p>Catalogue metadata checked. Full snapshot inspection exceeded the automatic inspection limit.</p>}
      {repository.cache.cacheDiagnostic && <p>{failureCauseLabel(repository.cache.cacheDiagnostic.cause)}.</p>}
      <DiagnosticCopyAction section="artifact-library" summary />
    </DiagnosticDetails>}
    {repository?.cache.refresh === "completed" && <p role="status">Catalogue refreshed automatically.</p>}
    {refreshResultPending && <p role="status">Another Diagnostics request was refreshing the catalogue. Check refresh status for its outcome.</p>}
    {repository?.cache.refresh === "deferred" && <p role="status">The catalogue exceeds the automatic refresh budget. Use Refresh catalogue to update it.</p>}
    {repository?.cache.refresh === "failed" && <p role="alert" className="text-destructive">Automatic catalogue refresh failed.
      {repository.cache.refreshedAt && <> Last successful refresh <LocalizedTime value={repository.cache.refreshedAt} />.</>}
      {repository.cache.refreshReason === "rate_limited" && " GitHub rate limited the refresh."}
      {repository.cache.refreshDiagnostic && <> {failureCauseLabel(repository.cache.refreshDiagnostic.cause)}.</>}
    </p>}
  </DiagnosticDomainFrame>;
}

export function ControlPlaneDomain({ deployment, observedAt, freshness }: {
  deployment: DeploymentMetadata | null; observedAt: string; freshness: Promise<InfrastructureFreshnessSnapshot>;
}) {
  const domain = controlPlaneDiagnosticDomain(Boolean(deployment));
  const deployed = deployment && getDeploymentDisplayModel(deployment);
  useDiagnosticEvidence("deployment", diagnosticEvidence(deployment ? {
    deployedRevision: deployment.commitSha, pullRequest: deployment.pullRequestNumber, deployedAt: deployment.deployedAt,
  } : undefined, deployment ? observedAt : undefined, { attemptedAt: deployment ? undefined : observedAt }));
  return <DiagnosticDomainFrame id={domain.key} state={domain.state} freshness={<>Deployment metadata read <LocalizedTime value={observedAt} />.</>}>
    {deployed ? <div id={domain.checks[0].id}><DiagnosticFields fields={[
      ["Deployed revision", <a key="deployment" className="font-mono underline" href={deployed.commitUrl}>{deployed.shortCommitSha}</a>],
      ["Deployed at", <LocalizedTime key="deployed-at" value={deployed.deployedAt} />],
      ...(deployed.pullRequestNumber ? [["Pull request", <a key="pull-request" className="underline" href={deployed.pullRequestUrl}>#{deployed.pullRequestNumber}</a>] as const] : []),
    ]} /></div> : <Checks checks={domain.checks} />}
    <Suspense fallback={<p role="status">Checking infrastructure freshness…</p>}>
      <ApplicationControlPlaneDiagnostics initial={freshness} />
    </Suspense>
  </DiagnosticDomainFrame>;
}

function runtimeInfrastructureReadiness(runtime: ADTRuntimeDiagnostic | null) {
  return runtime?.readinessAccepted ? "available"
    : runtime?.httpStatus && runtime.authenticationAccepted === null ? "not_verified" : "unavailable";
}

function RuntimeInfrastructureStatus({ runtime }: { runtime: ADTRuntimeDiagnostic | null }) {
  const readiness = runtimeInfrastructureReadiness(runtime);
  const badge = readiness === "available" ? { label: "Available", tone: "positive" as const }
    : readiness === "unavailable" ? { label: "Unavailable", tone: "negative" as const }
      : { label: "Not verified", tone: "warning" as const };
  return <DiagnosticFields fields={[["Infrastructure readiness", <DiagnosticStatusBadge key="readiness" presentation={badge} />]]} />;
}

export function RuntimeInfrastructurePending({ initial }: { initial: Promise<Observation<ADTRuntimeDiagnostic>> }) {
  const runtime = use(initial);
  useDiagnosticEvidence("runtime", reportObservation({ result: runtime, lastGood: runtime }, runtimeDetails));
  return <DiagnosticDomainFrame id="adt-runtime" state="pending" freshness={<ObservationFreshness state={{ result: runtime, lastGood: runtime }} />}>
    <RuntimeInfrastructureStatus runtime={runtime.value} />
    <p role="status">Checking Runtime execution path…</p>
  </DiagnosticDomainFrame>;
}

function runtimeDetails(runtime: ADTRuntimeDiagnostic) {
  const verified = runtime.readinessAccepted && runtime.protocolCompatible;
  return {
    infrastructureReadiness: runtimeInfrastructureReadiness(runtime),
    configured: runtime.configured, reachable: runtime.reachable, authenticationAccepted: runtime.authenticationAccepted,
    protocolCompatible: runtime.authenticationAccepted ? runtime.protocolCompatible : undefined,
    openaiAgents: verified ? runtime.capabilityAvailable : undefined, langgraphGraph: verified ? runtime.graphCapabilityAvailable : undefined,
    adrianSecurity: verified ? runtime.adrianSecurityCapabilityAvailable : undefined, adrianSecurityTest: verified ? runtime.adrianSecurityTestCapabilityAvailable : undefined,
    wrappingKeyCompatible: verified ? runtime.wrappingKeyMatches : undefined, elapsedMs: runtime.elapsedMs,
    runtimeRevision: runtime.runtimeRevision, runtimeFreshness: runtime.runtimeFreshness ?? "unknown",
    runtimeReleaseRevision: runtime.runtimeReleaseRevision, expectedRuntimeReleaseRevision: runtime.expectedRuntimeReleaseRevision,
    httpStatus: runtime.httpStatus, failure: runtime.readinessFailure,
    reference: diagnosticFailure({ requestId: runtime.readinessRequestId })?.requestId,
  };
}

export function RuntimeDomain({ initial }: { initial: DiagnosticObservations["runtime"] }) {
  const observation = useDiagnosticObservation("runtime", initial);
  const runtime = observation.lastGood.value;
  const domain = runtimeDiagnosticDomain(observation.result.value ?? undefined);
  const current = observation.result.value;
  const historical = observation.result !== observation.lastGood && Boolean(runtime);
  const path = current?.executionPath ?? runtime?.executionPath;
  useDiagnosticEvidence("runtime", reportObservation(observation, runtimeDetails, runtime?.infrastructureObservedAt, historical ? diagnosticFailure({
    cause: current?.readinessFailure?.cause, requestId: current?.readinessRequestId,
    httpStatus: current?.readinessFailure?.upstreamStatus ?? current?.httpStatus,
  }) : undefined));
  const state = observationState(observation, domain.state);
  return <DiagnosticDomainFrame id={domain.key} state={state} attention={domainAttention(domain, state, runtime ? undefined : domain.key)}
    freshness={<ObservationFreshness state={observation} observedAt={runtime?.infrastructureObservedAt} historical={historical} />}>
    <RuntimeInfrastructureStatus runtime={runtime} />
    <DiagnosticActions>
      <ObservationRefresh pending={observation.pending} onRefresh={() => observation.refresh()} label="Check Runtime readiness" />
    </DiagnosticActions>
    <ADTRuntimeExecutionPathDiagnostic observation={path} refreshing={observation.pending}
      failedAt={observation.result.value ? undefined : observation.result.observedAt} />
    {runtime && <DiagnosticDetails title="Infrastructure readiness details">
      <Checks checks={runtimeDiagnosticChecks(runtime)} />
      <DiagnosticCopyAction section="adt-runtime" summary />
    </DiagnosticDetails>}
  </DiagnosticDomainFrame>;
}

function withCurrentRunnerControl(
  runner: Awaited<DiagnosticObservations["runner"]>["value"],
  current: ReturnType<typeof useRunnerControl>["current"],
) {
  return runner ? { ...runner, control: current ? { state: "available" as const, value: current } : { state: "unavailable" as const } } : undefined;
}

function runnerFailure(failure?: { failureCause?: string; incidentId?: string; upstreamHttpStatus?: number; category?: string; transport?: string }) {
  return failure && diagnosticFailure({
    cause: failure.failureCause ?? failure.transport ?? failure.category, requestId: failure.incidentId, httpStatus: failure.upstreamHttpStatus,
  });
}

export function RunnerDomain({ initial, expectedDigest }: { initial: DiagnosticObservations["runner"]; expectedDigest?: string }) {
  const observation = useDiagnosticObservation("runner", initial);
  const control = useRunnerControl(observation.original);
  const runner = withCurrentRunnerControl(observation.result.value, control.current);
  const lastAvailable = observation.lastGood.value;
  const domain = runnerDiagnosticDomain(runner);
  const pending = observation.pending || control.readPending || Boolean(control.action);
  const state = pending ? "refreshing" : observationState(observation, domain.state);
  const readiness = state === "healthy" ? { label: "Ready", tone: "positive" as const }
    : state === "degraded" ? { label: "Not verified", tone: "warning" as const } : diagnosticBadges[state];
  const verifiedControl = control.current ?? control.lastConfirmed?.value;
  useDiagnosticEvidence("runner", reportObservation(observation, value => {
    const capabilities = value.connection.capabilities;
    const environments = value.environments.state === "available" ? value.environments.value.map(item => item.environment) : undefined;
    return {
      connection: value.connection.state, protocol: value.connection.compatibility?.protocol ?? "unknown",
      runnerRelease: value.connection.compatibility?.runnerRevision ?? "unknown", codexVersion: value.connection.compatibility?.codexVersion ?? "unknown",
      runnerBuild: capabilities?.runnerVersion === "development" ? undefined : capabilities?.runnerVersion,
      protocolVersion: capabilities?.protocolVersion, expectedReleaseRevision: EXPECTED_RUNNER_RELEASE.runnerRevision,
      releaseRevision: capabilities?.releaseMetadata === "current" ? capabilities.runnerRevision : undefined,
      cliVersion: capabilities?.releaseMetadata === "current" ? capabilities.codexVersion : undefined,
      codexCliReady: capabilities?.codexAvailable, deviceAuthSupported: capabilities?.deviceAuth, jobExecutionSupported: capabilities?.jobExecution,
      chatGptAuthenticated: value.authentication.state === "available" ? value.authentication.value.connected : "unknown",
      environments: environments && { configured: environments.length, enabled: environments.filter(item => item.enabled).length,
        ready: environments.filter(item => item.enabled && item.ready).length, managed: environments.filter(item => item.managedRepository).length },
      capabilityFailure: value.capabilities.state === "unavailable" ? runnerFailure(value.capabilities.failure) : undefined,
      authFailure: value.authentication.state === "unavailable" ? runnerFailure(value.authentication.failure) : undefined,
      environmentFailure: value.environments.state === "unavailable" ? runnerFailure(value.environments.failure) : undefined,
    };
  }, undefined, observation.result !== observation.lastGood && observation.result.value?.capabilities.state === "unavailable"
    ? runnerFailure(observation.result.value.capabilities.failure) : undefined));
  useDiagnosticEvidence("control", diagnosticEvidence(verifiedControl && {
    emergencyStopped: verifiedControl.emergencyStopped, updatedAt: verifiedControl.updatedAt, role: verifiedControl.role,
    executorHealthy: verifiedControl.executor?.healthy, hardRestartAttempted: verifiedControl.hardRestart.attempted,
    hardRestartSucceeded: verifiedControl.hardRestart.succeeded, hardRestartReason: verifiedControl.hardRestart.reason,
    restartFailure: runnerFailure(verifiedControl.hardRestart.failure), executorFailure: runnerFailure(verifiedControl.executorFailure),
  }, control.current ? control.observedAt : control.lastConfirmed?.observedAt, {
    pending: Boolean(control.action) || control.readPending || observation.pending,
    attemptedAt: control.current ? undefined : control.observedAt,
    failure: control.uncertain ? { ...control.failureEvidence, outcome: "unconfirmed" } : control.failureEvidence,
  }));
  return <DiagnosticDomainFrame id={domain.key} state={state} attention={domainAttention(domain, state)}
    note={state === "not-configured" ? "Optional execution provider." : undefined}
    freshness={<ObservationFreshness state={observation} historical={observation.result !== observation.lastGood && Boolean(lastAvailable)} />}>
    <DiagnosticFields fields={[
      ["Runner operational readiness", <DiagnosticStatusBadge key="runner-ready" presentation={readiness} />],
      ["Runner connection", runner?.connection.label ?? "Not verified"],
      ["Emergency stop", control.current ? control.current.emergencyStopped ? "Active" : "Clear" : "Not verified"],
    ]} />
    <CodexRunnerOperationalStatus connection={lastAvailable?.connection ?? { state: "unavailable", label: "Runner unavailable" }}
      runnerControl={control} expectedDigest={lastAvailable ? expectedDigest : undefined}
      refresh={<ObservationRefresh pending={observation.pending} onRefresh={observation.refresh} label="Check Runner readiness" />}
      readiness={<DiagnosticDetails title="Observed Runner readiness" open={domain.state === "failed" || undefined}>
        <Checks checks={domain.checks.filter(check => check.contributes !== false || check.id === "runner-job-readiness")} />
        <DiagnosticCopyAction section="codex-runner" summary />
      </DiagnosticDetails>} />
  </DiagnosticDomainFrame>;
}
