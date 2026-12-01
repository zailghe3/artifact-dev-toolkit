"use client";

import { createContext, use, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  refreshRepositoryObservation, refreshRunnerObservation, refreshRuntimeObservation,
} from "@/app/(application)/diagnostics/actions";
import { LocalizedTime } from "@/components/LocalizedTime";
import { buttonStyles } from "@/components/Ui";
import { apiErrorMessage, apiRequest, ApiRequestError } from "@/lib/api-request";
import { runnerControlStatusSchema, type RunnerControlStatus } from "@/lib/codex-runner-operational-contract";
import type { RepositoryAuthenticationDiagnostics } from "@/lib/repository-diagnostics";
import type { DiagnosticValues, Observation, ObservationScope } from "@/lib/diagnostic-observations";
import { failureCauseLabel } from "@/lib/failure-cause-label";

type ObservationUpdate<T> = {
  result: Observation<T>;
  lastGood: Observation<T>;
  pending?: boolean;
};
type Updates = { [K in ObservationScope]?: ObservationUpdate<DiagnosticValues[K]> };
type Refreshers = { [K in ObservationScope]: () => Promise<Observation<DiagnosticValues[K]>> };
type RepositoryObservationMode = Parameters<typeof refreshRepositoryObservation>[0];
type ControlAction = "emergency-stop" | "resume";
type ControlObservation = Observation<RunnerControlStatus> & { failure?: string; unconfirmed?: boolean };
type ConfirmedControl = { value: RunnerControlStatus; observedAt: string };
type ControlEvidence = {
  result: ControlObservation;
  lastConfirmed?: ConfirmedControl;
  uncertain: boolean;
};

const unavailable = () => ({ value: null, observedAt: new Date().toISOString() });

function observedRunnerControl(observation: Observation<DiagnosticValues["runner"]>): ControlObservation {
  const control = observation.value?.control;
  return { value: control?.state === "available" ? control.value : null, observedAt: observation.observedAt };
}

async function requestRunnerControl(action?: ControlAction): Promise<ControlObservation> {
  try {
    const schema = action
      ? runnerControlStatusSchema.refine(value => value.emergencyStopped === (action === "emergency-stop"))
      : runnerControlStatusSchema;
    const value = await apiRequest("/api/workflow-connections/codex-runner/control", {
      signal: AbortSignal.timeout(40_000),
      ...(action && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) }),
    }, undefined, { schema, maxBytes: 32_768 });
    // The stop response can carry an executor sample taken before the restart.
    return { value: action === "emergency-stop" ? { ...value, executor: null } : value, observedAt: new Date().toISOString() };
  } catch (error) {
    return {
      ...unavailable(),
      failure: apiErrorMessage(error, "Runner execution controls could not be verified.",
        "Query execution controls to verify the current state."),
      unconfirmed: Boolean(action) && (!(error instanceof ApiRequestError) || error.outcome === "unconfirmed"),
    };
  }
}

const Context = createContext<{
  updates: Updates;
  refresh: <K extends ObservationScope>(scope: K, previous: ObservationUpdate<DiagnosticValues[K]>, repositoryMode?: RepositoryObservationMode) => void;
  controlEvidence?: ControlEvidence;
  controlAction?: ControlAction;
  queryControl: () => Promise<void>;
  changeControl: (action: ControlAction, initial: Observation<RunnerControlStatus>) => Promise<boolean>;
} | null>(null);

export function DiagnosticsObservations({ children }: { children: React.ReactNode }) {
  const [updates, setUpdates] = useState<Updates>({});
  const inFlight = useRef(new Set<ObservationScope>());
  const [controlEvidence, setControlEvidence] = useState<ControlEvidence>();
  const [controlAction, setControlAction] = useState<ControlAction>();
  const controlRequests = useRef({ issued: 0, applied: 0, mutating: false, evidence: undefined as ControlEvidence | undefined });

  function publishControl(result: ControlObservation) {
    const requests = controlRequests.current;
    const lastConfirmed = result.value ? { value: result.value, observedAt: result.observedAt } : requests.evidence?.lastConfirmed;
    const previous = requests.evidence;
    const next = {
      result: !result.value && previous?.uncertain && !result.unconfirmed ? { ...result, failure: previous.result.failure } : result,
      lastConfirmed,
      uncertain: !result.value && Boolean(result.unconfirmed || previous?.uncertain),
    };
    requests.evidence = next;
    setControlEvidence(next);
  }

  function acceptControlRead(request: number, result: ControlObservation) {
    const requests = controlRequests.current;
    if (requests.mutating || request <= requests.applied) return;
    requests.applied = request;
    publishControl(result);
  }

  async function queryControl() {
    const request = ++controlRequests.current.issued;
    acceptControlRead(request, await requestRunnerControl());
  }

  async function changeControl(action: ControlAction, initial: Observation<RunnerControlStatus>) {
    const requests = controlRequests.current;
    const current = (requests.evidence?.result ?? initial).value;
    if (requests.mutating || !current || current.emergencyStopped !== (action === "resume")) return false;

    requests.mutating = true;
    setControlAction(action);
    const result = await requestRunnerControl(action);
    // A read begun before the mutation settled cannot establish post-mutation state.
    requests.applied = requests.issued;
    publishControl(result);
    requests.mutating = false;
    setControlAction(undefined);
    return Boolean(result.value);
  }

  async function refresh<K extends ObservationScope>(scope: K, previous: ObservationUpdate<DiagnosticValues[K]>, repositoryMode?: RepositoryObservationMode) {
    if (inFlight.current.has(scope)) return;
    inFlight.current.add(scope);
    const refreshers: Refreshers = {
      repository: () => refreshRepositoryObservation(repositoryMode),
      runtime: refreshRuntimeObservation,
      runner: async () => {
        const request = ++controlRequests.current.issued;
        const result = await refreshRunnerObservation().catch(unavailable);
        acceptControlRead(request, observedRunnerControl(result));
        return result;
      },
    };
    setUpdates(current => ({ ...current, [scope]: { ...previous, pending: true } }));
    let result: Observation<DiagnosticValues[K]>;
    try {
      result = await refreshers[scope]();
    } catch {
      result = unavailable();
    } finally {
      inFlight.current.delete(scope);
    }
    setUpdates(current => ({ ...current, [scope]: { result, lastGood: result.value ? result : previous.lastGood } }));
  }
  return <Context value={{ updates, refresh, controlEvidence, controlAction, queryControl, changeControl }}>{children}</Context>;
}

function useObservationContext() {
  const context = use(Context);
  if (!context) throw new Error("Missing diagnostics observations");
  return context;
}

export function useAuthenticationObservation(initial: Promise<Observation<RepositoryAuthenticationDiagnostics>>) {
  const original = use(initial);
  const update = useObservationContext().updates.repository;
  return { result: update?.result ?? original, lastGood: update?.lastGood.value ? update.lastGood : original, pending: update?.pending };
}

export function useRunnerControl(original: Observation<DiagnosticValues["runner"]>) {
  const { controlEvidence, controlAction, queryControl, changeControl } = useObservationContext();
  const initial = observedRunnerControl(original);
  const result = controlEvidence?.result ?? initial;
  return {
    current: controlAction ? null : result.value,
    observedAt: result.observedAt,
    lastConfirmed: controlEvidence?.lastConfirmed ?? (initial.value ? { value: initial.value, observedAt: initial.observedAt } : undefined),
    action: controlAction,
    failure: result.failure,
    uncertain: controlEvidence?.uncertain ?? false,
    query: queryControl,
    change: (action: ControlAction) => changeControl(action, initial),
  };
}

export function useDiagnosticObservation<K extends ObservationScope>(scope: K, initial: Promise<Observation<DiagnosticValues[K]>>) {
  const context = useObservationContext();
  const original = use(initial);
  const update: ObservationUpdate<DiagnosticValues[K]> = context.updates[scope] ?? { result: original, lastGood: original };
  return { ...update, original, refresh: (repositoryMode?: RepositoryObservationMode) => context.refresh(scope, update, repositoryMode) };
}

export function ObservationControls({ state, onRefresh, disabled, refreshLabel }: {
  state: ObservationUpdate<unknown>;
  onRefresh?: () => void;
  disabled?: boolean;
  refreshLabel?: string;
}) {
  const stale = !state.result.value && state.lastGood.value;
  const time = state.lastGood.value ? state.lastGood.observedAt : state.result.observedAt;
  const failure = state.result.diagnostic;
  const cause = failure?.execution?.cause ?? failure?.runner?.failureCause ?? failure?.transport??failure?.runnerCode;
  const reference = failure?.requestId ?? failure?.runner?.incidentId;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <p role={state.result.value ? "status" : "alert"}>
        {state.pending ? "Refreshing… "
          : stale ? "Refresh failed. Last available observation was at "
          : state.result.value ? "Observed " : "Observation unavailable as of "}
        <LocalizedTime value={time} />
        {cause && <>. {failureCauseLabel(cause)}</>}
        {reference && <>. Reference {reference}</>}
      </p>
      {onRefresh && (
        <button type="button" className={buttonStyles.subtle} disabled={state.pending || disabled} onClick={onRefresh}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          {refreshLabel ?? (state.result.value ? "Refresh observation" : "Retry observation")}
        </button>
      )}
    </div>
  );
}
