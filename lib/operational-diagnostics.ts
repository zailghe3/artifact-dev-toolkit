import type { RuntimeExecutionPathObservation, RuntimeReadinessObservation } from "./diagnostic-observations.ts";
import type { ADTRuntimeDiagnostic } from "./adt-runtime-client.ts";
import type { RuntimeManagementDiagnostic } from "../adt-runtime/src/runtime-control-contract.ts";
import type { RunnerAuthEnvironmentDiagnostics } from "./codex-runner-client.ts";
import type { RunnerObservation, RunnerReadFailure, SafeRunnerDiagnostics } from "./codex-runner-diagnostics.ts";
import { authorizationStatusPresentation, configurationStatusPresentation, installationStatusPresentation, permissionStatusPresentation, repositoryMatchPresentation, revisionStatusPresentation, cacheStatusPresentation, validationStatusPresentation, type DiagnosticStatusPresentation } from "./diagnostics-presentation.ts";
import type { RepositoryAuthenticationDiagnostics, RepositoryDiagnostics } from "./repository-diagnostics.ts";
import { failureCauseLabel } from "./failure-cause-label.ts";
import { catalogueDiagnosticMessage } from "./catalogue-presentation.ts";

export type DomainKey = "authentication-access" | "artifact-library" | "application-control-plane" | "adt-runtime" | "codex-runner";
export type DomainState = "healthy" | "degraded" | "failed" | "not-configured" | "pending";
export type DiagnosticCheck = { id: string; label: string; status: DiagnosticStatusPresentation; value?: string; guidance?: string; contributes?:boolean };
export type DiagnosticDomain = { key: DomainKey; title: string; state: DomainState; checks: DiagnosticCheck[] };
export type OperationalContributor = { id: string; message: string; href: string };

const status = (label: string, tone: DiagnosticStatusPresentation["tone"], description?: string): DiagnosticStatusPresentation => ({ label, tone, ...(description ? { description } : {}) });
const checkState = (checks: DiagnosticCheck[]): DomainState => checks.some(check => check.contributes!==false&&check.status.tone === "negative") ? "failed" : checks.some(check => check.contributes!==false&&(check.status.tone === "warning" || check.status.tone === "neutral")) ? "degraded" : "healthy";
const groupedConfiguration = (d: RepositoryAuthenticationDiagnostics, names: string[]) => {
  const states = names.map(name => d.configuration.authSecrets[name]);
  return configurationStatusPresentation(states.includes("invalid") ? "invalid" : states.includes("missing") ? "missing" : "configured");
};

export function authenticationDiagnosticChecks(d: RepositoryAuthenticationDiagnostics): DiagnosticCheck[] {
  return [
    { id: "session", label: "Signed-in session", status: status("Valid", "positive"), value: `@${d.identity.login} · GitHub ID ${d.identity.githubId}` },
    { id: "repository-match", label: "Configured/stored repository", status: repositoryMatchPresentation(d.authorization.repositoryMatches) },
    { id: "authorization", label: "Live repository authorisation", status: authorizationStatusPresentation(d.authorization.liveState) },
    { id: "installation", label: "GitHub App installation", status: installationStatusPresentation(d.installation.state) },
    { id: "permissions", label: "Contents read", status: permissionStatusPresentation(d.permissions.contentsRead) },
    { id: "permissions-write", label: "Contents write", status: permissionStatusPresentation(d.permissions.contentsWrite) },
    { id: "github-app-configuration", label: "GitHub App configuration", status: groupedConfiguration(d, ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY"]) },
    { id: "session-configuration", label: "Session configuration", status: groupedConfiguration(d, ["SESSION_SECRET"]) },
  ];
}

export function artifactLibraryDiagnosticChecks(d: RepositoryDiagnostics): DiagnosticCheck[] {
  return [
    { id: "artifact-repository", label: "Artifact repository", status: d.configuration.backend === "invalid" || (d.configuration.backend === "github" && (!d.configuration.owner || !d.configuration.repository)) ? status("Invalid", "negative") : status("Configured", "positive") },
    { id: "repository-revision", label: "Repository revision", status: revisionStatusPresentation(d.repositoryRevision.state), value: d.repositoryRevision.value?.slice(0, 12) },
    { id: "cache-binding", label: "Cache binding", status: configurationStatusPresentation(d.configuration.cacheBinding) },
    { id: "catalogue-cache", label: "Catalogue/cache", status: d.cache.refresh === "in_progress"
      ? status("Refresh result pending", "neutral")
      : cacheStatusPresentation(d.cache.state),
      ...(d.cache.cacheDiagnostic ? { value: catalogueDiagnosticMessage(d.cache.cacheDiagnostic) } : {}) },
    { id: "artifact-validation", label: "Content validation", status: validationStatusPresentation(d.validation.state), ...(d.validation.state === "not_run" ? { contributes: false } : {}) },
  ];
}

export function runtimeDiagnosticChecks(runtime: ADTRuntimeDiagnostic): DiagnosticCheck[] {
  if (!runtime.configured) return [{ id: "runtime-configuration", label: "Configuration", status: status("Missing", "negative", "Workflow execution requires the independently deployed ADT Runtime.") }];
  const unknown = (id: string, label: string): DiagnosticCheck => ({ id, label, status: status("Not verified", "warning", "A prerequisite check did not complete successfully.") });
  const checks: DiagnosticCheck[] = [{ id: "runtime-configuration", label: "Configuration", status: status("Configured", "positive") }];
  checks.push({ id: "runtime-reachability", label: "Reachability", status: runtime.reachable ? status("Available", "positive") : status("Unavailable", "negative", "The Runtime readiness endpoint could not be reached."), ...(runtime.httpStatus ? { value: `HTTP ${runtime.httpStatus}` } : {}) });
  if (runtime.readinessAccepted === false) {
    const detail = runtime.readinessFailure && failureCauseLabel(runtime.readinessFailure.cause);
    const reference = runtime.readinessRequestId ? `Reference ${runtime.readinessRequestId}` : undefined;
    checks.push({ id: "runtime-readiness", label: "Signed readiness", status: status("Unavailable", "negative", detail),
      value: [runtime.elapsedMs+" ms", reference].filter(Boolean).join(" · ") });
  }
  if (!runtime.reachable) return [...checks, unknown("runtime-authentication", "Request authentication"), unknown("runtime-protocol", "Protocol compatibility"), unknown("runtime-capability", "openai-agents capability"), unknown("runtime-graph-capability", "langgraph:graph capability"), unknown("runtime-wrapping-key", "Wrapping-key compatibility")];
  checks.push({ id: "runtime-authentication", label: "Readiness authentication", status: runtime.authenticationAccepted === null
    ? status("Not verified", "warning")
    : runtime.authenticationAccepted ? status("Accepted", "positive") : status("Rejected", "negative") });
  if (!runtime.authenticationAccepted) return [...checks, unknown("runtime-protocol", "Protocol compatibility"), unknown("runtime-capability", "openai-agents capability"), unknown("runtime-graph-capability", "langgraph:graph capability"), unknown("runtime-wrapping-key", "Wrapping-key compatibility")];
  checks.push({ id: "runtime-protocol", label: "Protocol compatibility", status: runtime.protocolCompatible ? status("Compatible", "positive") : status("Incompatible", "negative", "Deploy a Runtime version compatible with this application.") });
  if (!runtime.protocolCompatible) return [...checks, unknown("runtime-capability", "openai-agents capability"), unknown("runtime-graph-capability", "langgraph:graph capability"), unknown("runtime-wrapping-key", "Wrapping-key compatibility")];
  if (runtime.readinessAccepted === false) return [...checks,
    unknown("runtime-capability", "openai-agents capability"), unknown("runtime-graph-capability", "langgraph:graph capability"),
    unknown("runtime-wrapping-key", "Wrapping-key compatibility")];
  checks.push({ id: "runtime-capability", label: "openai-agents capability", status: runtime.capabilityAvailable ? status("Available", "positive") : status("Unavailable", "negative", "The deployed Runtime does not advertise openai-agents.") });
  checks.push({ id: "runtime-graph-capability", label: "langgraph:graph capability", status: runtime.graphCapabilityAvailable ? status("Available", "positive") : status("Unavailable", "negative", "Current Workflow execution requires the generic graph capability.") });
  checks.push({ id: "runtime-adrian-capability", label: "Adrian enforcement capability", status: runtime.adrianSecurityCapabilityAvailable ? status("Available", "positive") : status("Not advertised", "neutral", "Secured Agents require this optional capability."), contributes: false });
  checks.push({ id: "runtime-adrian-test-capability", label: "Adrian profile-test capability", status: runtime.adrianSecurityTestCapabilityAvailable ? status("Available", "positive") : status("Not advertised", "neutral", "Security Profile testing requires this optional capability."), contributes: false });
  checks.push({ id: "runtime-wrapping-key", label: "Wrapping-key compatibility", status: runtime.wrappingKeyMatches ? status("Compatible", "positive") : status("Mismatch", "negative", "The application and Runtime wrapping-key configuration do not match.") });
  const freshness = runtime.runtimeFreshness ?? "unknown";
  checks.push({ id: "runtime-freshness", label: "Runtime version", status: freshness === "current" ? status("Current", "positive") : freshness === "superseded" ? status("Update required", "warning", "A newer Runtime-impacting change exists.") : status("Not verified", "warning", "Runtime component freshness could not be established."), value: [runtime.runtimeRevision ? `Build ${runtime.runtimeRevision.slice(0, 12)}` : undefined, runtime.runtimeReleaseRevision ? `Release ${runtime.runtimeReleaseRevision}` : "Release unavailable", runtime.expectedRuntimeReleaseRevision ? `Expected ${runtime.expectedRuntimeReleaseRevision}` : undefined].filter(Boolean).join(" · ") || undefined, contributes: false, ...(freshness === "superseded" ? { guidance: "Deploy the latest applicable ADT Runtime image." } : {}) });
  checks.push({ id: "runtime-elapsed", label: "Readiness elapsed time", status: status("Observed", "positive"), value: `${runtime.elapsedMs} ms` });
  return checks;
}

export function runtimeManagementChecks(diagnostic?: RuntimeManagementDiagnostic, observation?: RuntimeExecutionPathObservation["state"]): DiagnosticCheck[] {
  const unknown = observation === "authorization_required"
    ? status("Repository authorization required", "warning", "Sign in again with current repository access, then retry.")
    : status("Not verified", "warning");
  const management = diagnostic?.management;
  const managementStatus = !management || management.result === "not_configured" ? unknown
    : management.result === "ok" ? status("Available", "positive") : status("Unavailable", "negative",
      management.cause ? `${failureCauseLabel(management.cause)}. Reference ${management.requestId}.` : undefined);
  const dependencies = diagnostic?.dependencies;
  const required = dependencies && [dependencies.postgres.status, dependencies.checkpoints.status, dependencies.workflow.status];
  const failedStorage = dependencies && [["PostgreSQL",dependencies.postgres],["Checkpoints",dependencies.checkpoints],
    ["Workflow history",dependencies.workflow]].flatMap(([label,observation])=>typeof observation!=="string"&&observation.status==="unavailable"&&observation.cause?
      [`${label} · ${failureCauseLabel(observation.cause)}.`]:[]).join(" ");
  const workflowStatus = required?.includes("unavailable") ? status("Unavailable", "negative", failedStorage || undefined)
    : management?.result === "ok" && diagnostic?.workflowHistory?.result === "ok" && required?.every(value => value === "available")
      ? status("Verified", "positive") : unknown;
  return [
    { id: "runtime-management", label: "Management API readiness", status: managementStatus },
    { id: "runtime-workflow-storage", label: "Workflow storage readiness", status: workflowStatus },
    ...(dependencies?.broker.status === "unavailable" ? [{ id: "runtime-repository-broker",
      label: "Repository credential broker", status: status("Unavailable", "warning", dependencies.broker.cause ? `${failureCauseLabel(dependencies.broker.cause)}.` : undefined), contributes: false }] : []),
  ];
}

export function authEnvironmentStatusPresentation(auth: RunnerAuthEnvironmentDiagnostics): DiagnosticStatusPresentation {
  const tlsPathReady = auth.ipv4TlsConnectivity === "ok" || auth.ipv6TlsConnectivity === "ok";
  const networkReady = tlsPathReady;
  const customCaReady = auth.customCaSource === "none" || auth.customCaFileReadable === true;
  const ready = auth.codexAppServerReady && auth.codexVersionMatchesExpected && auth.systemCaBundlePresent && auth.systemCaBundleReadable && auth.systemCaBundleNonEmpty && customCaReady && auth.codexHomeReadable && auth.codexHomeWritable && networkReady;
  return ready ? status("Ready", "positive") : status("Needs attention", "negative", "One or more bounded Codex authentication, CA, DNS, or TLS-path prerequisites are unavailable.");
}

function runnerReadDetail(failure?: Partial<RunnerReadFailure>): string | undefined {
  const cause = failure?.failureCause ?? failure?.transport ?? failure?.category;
  if (!cause) return;
  const origin = failure?.origin ? `${failureCauseLabel(failure.origin)}. ` : "";
  const reference = failure?.incidentId ? ` Reference ${failure.incidentId}.` : "";
  return `${origin}${failureCauseLabel(cause)}.${reference}`;
}

function unavailableRunnerRead(value: RunnerObservation<unknown>, fallback?: string) {
  return value.state === "unavailable" ? runnerReadDetail(value.failure) ?? fallback : fallback;
}

function workspaceStatus(value: RunnerObservation<import("./codex-runner-client.ts").RunnerWorkspaceDiagnostics>): DiagnosticStatusPresentation {
  if (value.state === "not-observed") return status("Not observed", "neutral");
  if (value.state === "unavailable") return status("Unavailable", "negative", runnerReadDetail(value.failure));
  return value.value.filesystemReady ? status("Ready", "positive") : status("Unavailable", "negative");
}

function sandboxStatus(value: RunnerObservation<import("./codex-runner-client.ts").RunnerSandboxDiagnostics | null>): DiagnosticStatusPresentation {
  if (value.state === "not-observed") return status("Not observed", "neutral", "Passive diagnostics do not run the split execution-boundary probe.");
  if (value.state === "unavailable") return status("Unknown", "warning", runnerReadDetail(value.failure));
  if (value.value === null) return status("Unsupported", "warning");
  if (value.value.status === "available") return status("Available", "positive");
  return value.value.status === "unavailable" ? status("Unavailable", "negative", `Safe reason: ${value.value.reason}.`) : status("Unknown", "warning");
}

export function runnerDiagnosticChecks(runner: SafeRunnerDiagnostics): DiagnosticCheck[] {
  if (runner.connection.state === "configuration-missing") return [{ id: "runner-configuration", label: "Configuration", status: status("Not configured", "neutral", "Codex Runner is an optional execution provider until configured.") }];
  const checks: DiagnosticCheck[] = [{ id: "runner-configuration", label: "Configuration", status: status("Configured", "positive") }];
  if (runner.capabilities.state === "unavailable") {
    const responded = ["update-required", "access-denied", "invalid-response"].includes(runner.capabilities.reason);
    const detail = runnerReadDetail(runner.capabilities.failure);
    checks.push({ id: "runner-reachability", label: "Reachability", status: responded ? status("Available", "positive") : runner.capabilities.reason === "unreachable" ? status("Unavailable", "negative", detail ?? "Runner capabilities could not be reached.") : status("Unknown", "warning", detail) });
    checks.push({ id: "runner-protocol", label: "Protocol compatibility", status: runner.capabilities.reason === "update-required" ? status("Update required", "negative", detail) : status("Unknown", "warning", responded ? detail : undefined) });
    checks.push({ id: "runner-revision", label: "Runner revision", status: status("Not verified", "warning") });
    checks.push({ id: "runner-codex-cli", label: "Codex CLI / App Server", status: status("Not verified", "warning") });
    checks.push({ id: "runner-device-auth", label: "Device authentication", status: status("Not verified", "warning") });
    checks.push({ id: "runner-job-execution", label: "Job execution support", status: status("Not verified", "warning") });
  } else {
    const capabilities = runner.capabilities.value, compatibility = runner.connection.compatibility;
    checks.push({ id: "runner-reachability", label: "Reachability", status: status("Available", "positive") });
    checks.push({ id: "runner-protocol", label: "Protocol compatibility", status: compatibility?.protocol === "compatible" ? status("Compatible", "positive") : status(compatibility?.protocol === "incompatible" ? "Incompatible" : "Unknown", compatibility?.protocol === "incompatible" ? "negative" : "warning") });
    const revisionStatus = compatibility?.runnerRevision === "current" ? status("Current", "positive")
      : compatibility?.runnerRevision === "update_available" ? status("Update required", "negative")
      : compatibility?.runnerRevision === "runner_newer_than_adt" ? status("Runner newer than ADT", "warning", "Release compatibility is uncertain until ADT recognizes this Runner release.")
      : status("Unknown", "warning");
    checks.push({ id: "runner-revision", label: "Runner revision", status: revisionStatus, ...(capabilities.releaseMetadata === "current" ? { value: String(capabilities.runnerRevision) } : {}) });
    checks.push({ id: "runner-codex-cli", label: "Codex CLI / App Server", status: !capabilities.codexAvailable ? status("Unavailable", "negative") : compatibility?.codexVersion === "current" ? status("Ready", "positive") : status(compatibility?.codexVersion === "mismatch" ? "Version mismatch" : "Unknown", compatibility?.codexVersion === "mismatch" ? "negative" : "warning"), ...(capabilities.releaseMetadata === "current" ? { value: capabilities.codexVersion } : {}) });
    checks.push({ id: "runner-device-auth", label: "Device authentication", status: capabilities.deviceAuth ? status("Available", "positive") : status("Unavailable", "negative") });
    checks.push({ id: "runner-job-execution", label: "Job execution support", status: capabilities.jobExecution ? status("Available", "positive") : status("Unavailable", "negative") });
  }
  checks.push({ id: "runner-authentication", label: "Codex authentication", status: runner.authentication.state !== "available" ? status("Unknown", "warning", unavailableRunnerRead(runner.authentication)) : runner.authentication.value.connected ? status("Connected", "positive") : status("Disconnected", "warning", "Connect the Runner to ChatGPT from the existing connection interface.") });
  if (runner.control.state !== "available") checks.push({ id: "runner-control", label: "Execution boundary", status: status("Unknown", "warning", unavailableRunnerRead(runner.control)) });
  else {
    const control = runner.control.value;
    checks.push({ id: "runner-emergency-stop", label: "Emergency-stop latch", status: control.emergencyStopped ? status("Active", "negative") : status("Clear", "positive") });
    checks.push({ id: "runner-boundary", label: "Execution boundary", status: status(control.role === "controller" ? "Split" : "Integrated", "positive") });
    if (control.executor) checks.push({ id: "runner-executor", label: "Executor health", status: control.executor.healthy ? status("Healthy", "positive") : status("Unhealthy", "negative"), value: control.executor.activity ? `${control.executor.activity.category} activity · ${control.executor.activity.count}` : "No active execution" });
    else if (control.role === "controller") checks.push({ id: "runner-executor", label: "Executor health", status: status("Not verified", "warning") });
    if (control.hardRestart.attempted) {
      const historicalFailure = !control.hardRestart.succeeded && !control.emergencyStopped && (!control.executor || control.executor.healthy);
      checks.push({ id: "runner-hard-restart", label: "Last hard restart", status: control.hardRestart.succeeded ? status("Succeeded", "positive") : historicalFailure ? status("Historical failure", "warning", "The current execution boundary has recovered since the retained restart result.") : status("Failed", "negative") });
    }
  }
  const capabilities = runner.capabilities.state === "available" ? runner.capabilities.value : undefined;
  const auth = runner.authentication.state === "available" ? runner.authentication.value.connected : undefined;
  const control = runner.control.state === "available" ? runner.control.value : undefined;
  const environmentReady = runner.environments.state === "available"
    ? runner.environments.value.some(({ environment }) => environment.enabled && environment.ready) : undefined;
  const compatibility = runner.connection.compatibility;
  const prerequisites = [capabilities?.jobExecution, capabilities?.codexAvailable, auth,
    control && !control.emergencyStopped, control?.role === "integrated" ? true : control?.executor?.healthy, environmentReady,
    compatibility?.protocol === "compatible" ? true : compatibility?.protocol === "incompatible" ? false : undefined,
    compatibility?.runnerRevision === "current" ? true : compatibility?.runnerRevision === "update_available" ? false : undefined,
    compatibility?.codexVersion === "current" ? true : compatibility?.codexVersion === "mismatch" ? false : undefined];
  checks.push({ id: "runner-job-readiness", label: "Job execution readiness", contributes: false,
    status: prerequisites.includes(false) ? status("Unavailable", "negative")
      : prerequisites.every(value => value === true) ? status("Available", "positive") : status("Not verified", "warning") });
  if (runner.environments.state !== "available") checks.push({ id: "runner-environments", label: "Environment catalogue", status: status("Unknown", "warning", unavailableRunnerRead(runner.environments)) });
  else {
    const enabled = runner.environments.value.filter(item => item.environment.enabled), ready = enabled.filter(item => item.environment.ready);
    checks.push({ id: "runner-environments", label: "Environment catalogue", status: ready.length ? status("Ready", "positive") : status(enabled.length ? "No ready environments" : "No enabled environments", "negative"), value: `${ready.length} ready · ${enabled.length} enabled` });
    for (const item of enabled) {
      const prefix = `runner-environment-${item.environment.key}`;
      checks.push({ id: prefix, label: item.environment.name, status: item.environment.ready ? status("Ready", "positive") : status("Unavailable", "negative", runnerReadDetail(item.environment.readinessFailure)), value: item.environment.key });
      checks.push({ id: `${prefix}-workspace`, label: `${item.environment.name} workspace`, status: workspaceStatus(item.workspace), ...(item.workspace.state === "not-observed" ? { contributes: false } : {}), ...(item.workspace.state === "available" && item.workspace.value.headCommit ? { value: `${item.workspace.value.headCommit.slice(0, 12)} · ${item.workspace.value.dirty === true ? "Modified" : item.workspace.value.dirty === false ? "Clean" : "State unknown"}` } : {}) });
      checks.push({ id: `${prefix}-sandbox`, label: `${item.environment.name} sandbox`, status: sandboxStatus(item.sandbox),...(item.sandbox.state==="not-observed"?{contributes:false}:{}), ...(item.sandbox.state === "available" && item.sandbox.value ? { value: item.sandbox.value.backend } : {}) });
    }
  }
  if (runner.jobs.state === "not-observed") checks.push({ id: "runner-operations", label: "Current operations", status: status("Not queried", "neutral", "Query recent jobs before making a retry decision."), contributes: false });
  else if (runner.jobs.state !== "available") checks.push({ id: "runner-operations", label: "Current operations", status: status("Unknown", "warning", unavailableRunnerRead(runner.jobs, "The latest job observation failed; idle cannot be inferred.")) });
  else {
    const activeId = runner.jobs.value.capacity.activeJobId, active = activeId ? runner.jobs.value.jobs.find(job => job.jobId === activeId) : undefined;
    checks.push({ id: "runner-operations", label: "Current operations", status: status(active ? "Active" : "Idle", "positive"), value: active ? `${active.state} · ${active.environmentKey}` : `${runner.jobs.value.jobs.length} recent job(s)` });
  }
  if (runner.authEnvironment.state === "unavailable") checks.push({ id: "runner-auth-environment", label: "Auth environment", status: status("Unknown", "warning") });
  else if (runner.authEnvironment.state === "available") {
    const auth = runner.authEnvironment.value;
    checks.push({ id: "runner-auth-environment", label: "Auth environment", status: authEnvironmentStatusPresentation(auth), value: `App Server ${auth.codexAppServerReady ? "ready" : "unavailable"} · TLS ${auth.ipv4TlsConnectivity === "ok" || auth.ipv6TlsConnectivity === "ok" ? "verified" : "unavailable"} · Route ${auth.deviceAuthRoute.responseReceived ? "observed" : "unavailable"} · CA ${auth.systemCaBundleReadable && auth.systemCaBundleNonEmpty && (auth.customCaSource === "none" || auth.customCaFileReadable) ? "ready" : "unavailable"}` });
  }
  return checks;
}

export const diagnosticDomainTitles = {
  "authentication-access": "Authentication & access",
  "artifact-library": "Artifact Library",
  "application-control-plane": "Application / control plane",
  "adt-runtime": "ADT Runtime",
  "codex-runner": "Codex Runner",
} satisfies Record<DomainKey, string>;

export function diagnosticDomain(key: DomainKey, checks: DiagnosticCheck[], state = checkState(checks)): DiagnosticDomain {
  return { key, title: diagnosticDomainTitles[key], state, checks };
}

function unavailableCheck(id: string, label: string): DiagnosticCheck {
  return { id, label, status: status("Unavailable", "negative", "This domain could not be evaluated safely.") };
}

export function authenticationDiagnosticDomain(repository: RepositoryAuthenticationDiagnostics | null) {
  return diagnosticDomain("authentication-access", repository
    ? authenticationDiagnosticChecks(repository) : [unavailableCheck("authentication-diagnostics", "Authentication diagnostics")]);
}

export function artifactLibraryDiagnosticDomain(repository: RepositoryDiagnostics | null) {
  return diagnosticDomain("artifact-library", repository
    ? artifactLibraryDiagnosticChecks(repository) : [unavailableCheck("artifact-library-diagnostics", "Artifact Library diagnostics")],
  repository?.cache.refresh === "in_progress" ? "pending" : undefined);
}

export function repositoryDiagnosticDomains(repository: RepositoryDiagnostics | null) {
  return { authentication: authenticationDiagnosticDomain(repository), artifacts: artifactLibraryDiagnosticDomain(repository) };
}

export function runtimeDiagnosticDomain(runtime?: RuntimeReadinessObservation) {
  const checks = runtime ? runtimeDiagnosticChecks(runtime) : [unavailableCheck("runtime-reachability", "Runtime readiness")];
  return diagnosticDomain("adt-runtime", [...checks, ...runtimeManagementChecks(runtime?.executionPath?.diagnostic, runtime?.executionPath?.state)]);
}

export function runnerDiagnosticDomain(runner?: SafeRunnerDiagnostics) {
  const checks = runner ? runnerDiagnosticChecks(runner) : [unavailableCheck("runner-reachability", "Runner readiness")];
  return diagnosticDomain("codex-runner", checks, runner?.connection.state === "configuration-missing" ? "not-configured" : undefined);
}

export function controlPlaneDiagnosticDomain(deploymentConfigured: boolean) {
  return diagnosticDomain("application-control-plane", [{
    id: "deployment-identity", label: "Deployment identity",
    status: deploymentConfigured ? status("Available", "positive") : status("Development build", "neutral"),
  }], "healthy");
}

export function deriveOperationalDomains(repository: RepositoryDiagnostics | null, runtime: ADTRuntimeDiagnostic, runner: SafeRunnerDiagnostics, deploymentConfigured: boolean): DiagnosticDomain[] {
  const { authentication, artifacts } = repositoryDiagnosticDomains(repository);
  return [authentication, artifacts, controlPlaneDiagnosticDomain(deploymentConfigured), runtimeDiagnosticDomain(runtime), runnerDiagnosticDomain(runner)];
}

export function operationalOverall(domains: DiagnosticDomain[], pending = 0) {
  if (pending > 0) {
    return { state: "pending" as const, status: status("Checking", "neutral", "Waiting for required observations.") };
  }
  if (domains.some(domain => domain.state === "pending")) {
    return { state: "pending" as const, status: status("Refresh result pending", "neutral", "Check the Artifact Library to establish the outcome of the observed catalogue refresh.") };
  }
  const applicable = domains.filter(domain => domain.state !== "not-configured");
  const state: DomainState = applicable.some(domain => domain.state === "failed") ? "failed" : applicable.some(domain => domain.state === "degraded") ? "degraded" : "healthy";
  return { state, status: state === "healthy" ? status("Healthy", "positive", "All applicable operational domains are healthy.") : state === "degraded" ? status("Degraded", "warning", "One or more applicable domains require attention or could not be verified.") : status("Needs attention", "negative", "One or more applicable operational domains are unavailable or unhealthy.") };
}

export function operationalContributors(domains: DiagnosticDomain[], limit = 8): { contributors: OperationalContributor[]; omittedCount: number } {
  const all = domains.flatMap(domain => domain.state === "not-configured" ? [] : domain.checks.filter(check => check.contributes !== false && (check.status.tone === "negative" || check.status.tone === "warning")).map(check => ({ id: `${domain.key}-${check.id}`, message: `${domain.title}: ${check.label} is ${check.status.label.toLowerCase()}.`, href: `#${check.id}` })));
  return { contributors: all.slice(0, Math.max(0, limit)), omittedCount: Math.max(0, all.length - Math.max(0, limit)) };
}

/** Apply explicitly queried content validation without re-querying other services. */
export function withArtifactValidation(domains: DiagnosticDomain[], validation: RepositoryDiagnostics["validation"]): DiagnosticDomain[] {
  return domains.map(domain => {
    if (domain.key !== "artifact-library") return domain;
    const checks = domain.checks.map(check => check.id === "artifact-validation" ? { ...check, status: validationStatusPresentation(validation.state), contributes: validation.state !== "not_run" } : check);
    return { ...domain, checks, state: domain.state === "pending" ? "pending" : checkState(checks) };
  });
}
