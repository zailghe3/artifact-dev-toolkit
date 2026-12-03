import "server-only";

import { runnerReleaseFreshness } from "@/lib/codex-runner-compatibility";
import type { observeDiagnosticRepositoryAccess } from "@/lib/auth";
import { observe, type RuntimeExecutionPathObservation } from "@/lib/diagnostic-observations";
import { resolveRuntimeReleaseFreshness, runtimeFreshnessFromDiagnostic } from "@/lib/infrastructure-freshness-live";
import { collectInfrastructureFreshness } from "@/lib/infrastructure-freshness-service";
import { diagnoseADTRuntime, diagnoseADTRuntimeExecutionPath } from "@/lib/workflow-services";
import type { ADTRuntimeDiagnostic } from "@/lib/adt-runtime-client";
import type { SafeRunnerDiagnostics } from "@/lib/codex-runner-diagnostics";

type RepositoryAuthority = Awaited<ReturnType<typeof observeDiagnosticRepositoryAccess>>;

async function readExecutionPath(authority: Promise<RepositoryAuthority>): Promise<RuntimeExecutionPathObservation> {
  try {
    const access = await authority;
    if (access.state !== "authorized") return { state: access.state, observedAt: new Date().toISOString() };
    const diagnostic = await diagnoseADTRuntimeExecutionPath(access.access);
    return { state: "observed", diagnostic, observedAt: new Date().toISOString() };
  } catch {
    return { state: "unavailable", observedAt: new Date().toISOString() };
  }
}

export function startRuntimeReadiness(authority: Promise<RepositoryAuthority>) {
  const infrastructure = observe(async () => {
    const runtime = await diagnoseADTRuntime();
    const freshness = resolveRuntimeReleaseFreshness(runtime);
    return { ...runtime, runtimeFreshness: freshness.state, expectedRuntimeReleaseRevision: freshness.expectedReleaseRevision };
  });
  const executionPath = readExecutionPath(authority);
  return {
    infrastructure,
    combined: Promise.all([infrastructure, executionPath]).then(([observation, path]) =>
      observation.value ? {
        value: { ...observation.value, infrastructureObservedAt: observation.observedAt, executionPath: path },
        observedAt: observation.observedAt > path.observedAt ? observation.observedAt : path.observedAt,
      } : observation),
  };
}

export function observeDiagnosticFreshness(workerRevision: string | undefined,
  infrastructure: Promise<ADTRuntimeDiagnostic | null>, runner: Promise<SafeRunnerDiagnostics | null>) {
  return collectInfrastructureFreshness({
    workerRevision,
    runtimeFreshness: async () => {
      const value = await infrastructure;
      return value ? runtimeFreshnessFromDiagnostic(value) : { state: "unknown", unknownReason: "observation_unavailable" };
    },
    runnerFreshness: async () => {
      const value = (await runner)?.capabilities;
      return value?.state === "available" ? runnerReleaseFreshness(value.value) : { state: "unknown", unknownReason: "observation_unavailable" };
    },
  });
}
