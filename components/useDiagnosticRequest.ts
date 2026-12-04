"use client";

import { useCallback, useRef, useState } from "react";
import { ApiRequestError, apiErrorMessage } from "@/lib/api-request";
import { diagnosticEvidence, diagnosticFailure } from "@/lib/diagnostic-reports";

export function diagnosticApiFailure(error: unknown) {
  if (!(error instanceof ApiRequestError)) return undefined;
  return diagnosticFailure({
    cause: error.execution?.cause ?? error.runnerEvidence?.failureCause ?? error.causeCode ?? error.code,
    secondaryCause: error.execution?.secondaryCause ?? error.runnerEvidence?.secondaryCause,
    requestId: error.diagnostic?.requestId ?? error.runnerEvidence?.incidentId ?? error.requestId,
    httpStatus: error.execution?.upstreamStatus ?? error.runnerEvidence?.upstreamHttpStatus ?? error.status,
    outcome: error.outcome === "unconfirmed" ? "unconfirmed" : error.outcome === "rejected" ? "not_started"
      : error.outcome === "definitive_failure" ? "failed" : undefined,
  });
}

type Result<T> = { value: T; observedAt: string };
type Failure = { message: string; attemptedAt: string; classification?: ReturnType<typeof diagnosticApiFailure> };

export function useDiagnosticRequest<T>() {
  const [current, setResult] = useState<Result<T>>();
  const [failure, setFailure] = useState<Failure>();
  const [attemptInProgress, setAttemptInProgress] = useState<{ signal?: AbortSignal }>();
  const pending = Boolean(attemptInProgress && !attemptInProgress.signal?.aborted);
  const active = useRef<{ signal?: AbortSignal }>(undefined);

  const run = useCallback(async (request: () => Promise<T>, message: string, options?: {
    signal?: AbortSignal;
    errorMessage?: (error: unknown) => string;
  }) => {
    const signal = options?.signal;
    if (signal?.aborted || (active.current && !active.current.signal?.aborted)) return;
    const attempt = { signal };
    active.current = attempt;
    setAttemptInProgress(attempt);
    setFailure(undefined);
    try {
      const value = await request();
      if (signal?.aborted) return;
      setResult({ value, observedAt: new Date().toISOString() });
      return value;
    } catch (error) {
      if (signal?.aborted) return;
      setFailure({
        message: options?.errorMessage?.(error) ?? apiErrorMessage(error, message),
        attemptedAt: new Date().toISOString(), classification: diagnosticApiFailure(error),
      });
    } finally {
      if (active.current === attempt) {
        active.current = undefined;
        if (!signal?.aborted) setAttemptInProgress(undefined);
      }
    }
  }, []);

  function evidence(project: (value: T) => unknown) {
    return diagnosticEvidence(current && project(current.value), current?.observedAt, {
      pending, attemptedAt: failure?.attemptedAt, failure: failure?.classification,
    });
  }
  return { current, pending, failure, run, evidence };
}
