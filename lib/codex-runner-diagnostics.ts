import { CodexRunnerError, type CodexRunnerClient, type RunnerAuthEnvironmentDiagnostics, type RunnerAuthStatus, type RunnerCapabilities, type RunnerControlStatus, type RunnerEnvironmentDescriptor, type RunnerErrorCategory, type RunnerJobList, type RunnerSandboxDiagnostics, type RunnerTransportReason, type RunnerWorkspaceDiagnostics } from "./codex-runner-client.ts";
import { readRunnerFailureEvidence, type RunnerFailureEvidence } from "../codex-runner/src/runner-failure-contract.ts";
import { evaluateRunnerCompatibility } from "./codex-runner-compatibility.ts";
import type { SafeCodexConnectionStatus } from "./codex-runner-status.ts";

export type RunnerReadFailure = RunnerFailureEvidence & { category: RunnerErrorCategory; transport?: RunnerTransportReason };
type UnavailableObservation = { state: "unavailable"; failure?: RunnerReadFailure };
export type RunnerObservation<T> = { state: "available"; value: T } | UnavailableObservation | { state: "not-observed" };
export type RunnerCapabilityFailure = "unreachable" | "access-denied" | "update-required" | "invalid-response" | "unknown";
export type RunnerCapabilityObservation = { state: "available"; value: RunnerCapabilities } | (UnavailableObservation & { reason: RunnerCapabilityFailure });
export type SafeRunnerEnvironmentDiagnostic = { environment: RunnerEnvironmentDescriptor; workspace: RunnerObservation<RunnerWorkspaceDiagnostics>; sandbox: RunnerObservation<RunnerSandboxDiagnostics | null> };
export type SafeRunnerDiagnostics = {
  connection: SafeCodexConnectionStatus;
  capabilities: RunnerCapabilityObservation;
  authentication: RunnerObservation<RunnerAuthStatus>;
  control: RunnerObservation<RunnerControlStatus>;
  environments: RunnerObservation<SafeRunnerEnvironmentDiagnostic[]>;
  jobs: RunnerObservation<RunnerJobList>;
  authEnvironment: RunnerObservation<RunnerAuthEnvironmentDiagnostics>;
};

type RunnerDiagnosticClient = Pick<CodexRunnerClient, "capabilities" | "authStatus" | "controlStatus" | "environments" | "workspaceDiagnostics" | "sandboxDiagnostics" | "jobs">;
type Dependencies = { clientFactory: () => RunnerDiagnosticClient | Promise<RunnerDiagnosticClient>; logger?: (message: string) => void };
function unavailable(error?: unknown): UnavailableObservation {
  if (!(error instanceof CodexRunnerError)) return { state: "unavailable" };
  return { state: "unavailable", failure: { ...readRunnerFailureEvidence(error.details), category: error.category, transport: error.transport } };
}
const notObserved = <T>(): RunnerObservation<T> => ({ state: "not-observed" });
const observation = <T>(result: PromiseSettledResult<T>): RunnerObservation<T> => result.status === "fulfilled" ? { state: "available", value: result.value } : unavailable(result.reason);

function capabilityFailure(error: unknown): RunnerCapabilityFailure {
  if (!(error instanceof CodexRunnerError)) return "unknown";
  if (error.category === "runner_update_required") return "update-required";
  if (error.category === "access_denied" || error.category === "runner_unauthorized") return "access-denied";
  if (error.category === "invalid_response") return "invalid-response";
  if (error.category === "runner_unavailable" && error.transport) return "unreachable";
  return "unknown";
}

async function collectEnvironmentDiagnostics(client: RunnerDiagnosticClient, environments: RunnerEnvironmentDescriptor[], integrated: boolean): Promise<SafeRunnerEnvironmentDiagnostic[]> {
  return Promise.all(environments.map(async environment => {
    if (!environment.enabled) return { environment, workspace: notObserved(), sandbox: notObserved() };
    const [workspaceResult, sandboxResult] = await Promise.allSettled([
      client.workspaceDiagnostics(environment.key),
      integrated ? client.sandboxDiagnostics(environment.key) : Promise.resolve(null),
    ]);
    const workspace = observation(workspaceResult);
    const sandbox = integrated ? observation(sandboxResult) : notObserved<RunnerSandboxDiagnostics | null>();
    return { environment, workspace, sandbox };
  }));
}

function connectionFrom(capabilities: RunnerCapabilityObservation, authentication: RunnerObservation<RunnerAuthStatus>): SafeCodexConnectionStatus {
  if (capabilities.state === "unavailable") {
    if (capabilities.failure?.category === "configuration_missing") return { state: "configuration-missing", label: "Runner configuration missing or invalid" };
    if (capabilities.reason === "update-required") return { state: "update-required", label: "Runner update required" };
    return { state: "unavailable", label: "Runner unavailable" };
  }
  const value = capabilities.value, compatibility = evaluateRunnerCompatibility(value);
  if (!value.codexAvailable) return { state: "unavailable", label: "Runner unavailable", capabilities: value, compatibility };
  if (!value.deviceAuth) return { state: "update-required", label: "Runner update required", capabilities: value, compatibility };
  if (authentication.state !== "available") return { state: "unavailable", label: "Runner authentication status unavailable", capabilities: value, compatibility };
  return authentication.value.connected ? { state: "connected", label: "Connected to ChatGPT", capabilities: value, compatibility, auth: authentication.value } : { state: "disconnected", label: "Runner ready — ChatGPT not connected", capabilities: value, compatibility, auth: authentication.value };
}

export async function collectSafeRunnerDiagnostics(dependencies: Dependencies): Promise<SafeRunnerDiagnostics> {
  const logger = dependencies.logger ?? console.error;
  let client: RunnerDiagnosticClient;
  try { client = await dependencies.clientFactory(); }
  catch (error) {
    const connection: SafeCodexConnectionStatus = error instanceof CodexRunnerError && error.category === "configuration_missing" ? { state: "configuration-missing", label: "Runner configuration missing" } : { state: "unavailable", label: "Runner unavailable" };
    return { connection, capabilities: { ...unavailable(error), reason: "unknown" }, authentication: unavailable(), control: unavailable(), environments: unavailable(), jobs: unavailable(), authEnvironment: notObserved() };
  }
  const capabilitiesResult = (await Promise.allSettled([client.capabilities()]))[0];
  const capabilitiesFailure = capabilitiesResult.status === "rejected" ? capabilityFailure(capabilitiesResult.reason) : undefined;
  const capabilities: RunnerCapabilityObservation = capabilitiesResult.status === "fulfilled" ? { state: "available", value: capabilitiesResult.value } : { ...unavailable(capabilitiesResult.reason), reason: capabilitiesFailure! };
  if (capabilities.state === "unavailable") {
    logger(JSON.stringify({ event: "codex_runner_diagnostics_failed", stage: "capabilities", reason: capabilities.reason, failure: capabilities.failure }));
    return { connection: connectionFrom(capabilities, unavailable()), capabilities, authentication: unavailable(), control: unavailable(), environments: unavailable(), jobs: unavailable(), authEnvironment: notObserved() };
  }
  const [authenticationResult, controlResult, environmentsResult, jobsResult] = await Promise.allSettled([client.authStatus(), client.controlStatus(), client.environments(), client.jobs(5)]);
  const authentication = observation(authenticationResult);
  if (authentication.state === "unavailable") logger(JSON.stringify({ event: "codex_runner_diagnostics_failed", stage: "auth_status", failure: authentication.failure }));
  const connection = connectionFrom(capabilities, authentication);
  const control = observation(controlResult);
  const integrated = control.state === "available" && control.value.role === "integrated";
  let environments: RunnerObservation<SafeRunnerEnvironmentDiagnostic[]>;
  if (environmentsResult.status === "fulfilled") {
    const [environmentDiagnosticsResult] = await Promise.allSettled([collectEnvironmentDiagnostics(client, environmentsResult.value, integrated)]);
    environments = observation(environmentDiagnosticsResult);
  } else environments = unavailable(environmentsResult.reason);
  return { connection, capabilities, authentication, control, environments, jobs: observation(jobsResult), authEnvironment: notObserved() };
}

/** The bounded observations needed to answer whether the Runner can accept work.
 * Workspace, job history, sandbox, storage, and network probes intentionally remain
 * behind explicit operator actions in the diagnostics UI. */
export async function collectEssentialRunnerDiagnostics(dependencies: Dependencies): Promise<SafeRunnerDiagnostics> {
  const logger = dependencies.logger ?? console.error;
  let client: RunnerDiagnosticClient;
  try { client = await dependencies.clientFactory(); }
  catch (error) {
    const connection: SafeCodexConnectionStatus = error instanceof CodexRunnerError && error.category === "configuration_missing" ? { state: "configuration-missing", label: "Runner configuration missing" } : { state: "unavailable", label: "Runner unavailable" };
    return { connection, capabilities: { ...unavailable(error), reason: "unknown" }, authentication: unavailable(), control: unavailable(), environments: unavailable(), jobs: notObserved(), authEnvironment: notObserved() };
  }
  const capabilitiesResult = (await Promise.allSettled([client.capabilities()]))[0];
  const capabilities: RunnerCapabilityObservation = capabilitiesResult.status === "fulfilled" ? { state: "available", value: capabilitiesResult.value } : { ...unavailable(capabilitiesResult.reason), reason: capabilityFailure(capabilitiesResult.reason) };
  if (capabilities.state === "unavailable") return { connection: connectionFrom(capabilities, unavailable()), capabilities, authentication: unavailable(), control: unavailable(), environments: unavailable(), jobs: notObserved(), authEnvironment: notObserved() };
  const [authenticationResult, controlResult, environmentsResult] = await Promise.allSettled([client.authStatus(), client.controlStatus(), client.environments()]);
  const authentication = observation(authenticationResult);
  if (authentication.state === "unavailable") logger(JSON.stringify({ event: "codex_runner_diagnostics_failed", stage: "auth_status", failure: authentication.failure }));
  const environments: RunnerObservation<SafeRunnerEnvironmentDiagnostic[]> = environmentsResult.status === "fulfilled"
    ? { state: "available", value: environmentsResult.value.map(environment => ({ environment, workspace: notObserved(), sandbox: notObserved() })) }
    : unavailable(environmentsResult.reason);
  return { connection: connectionFrom(capabilities, authentication), capabilities, authentication, control: observation(controlResult), environments, jobs: notObserved(), authEnvironment: notObserved() };
}
