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
  const [pending, setPending] = useState(false);
  const active = useRef(false);

  const run = useCallback(async (request: () => Promise<T>, message: string, options?: {
    errorMessage?: (error: unknown) => string;
  }) => {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setFailure(undefined);
    try {
      const value = await request();
      setResult({ value, observedAt: new Date().toISOString() });
      return value;
    } catch (error) {
      setFailure({
        message: options?.errorMessage?.(error) ?? apiErrorMessage(error, message),
        attemptedAt: new Date().toISOString(), classification: diagnosticApiFailure(error),
      });
    } finally {
      active.current = false;
      setPending(false);
    }
  }, []);

  function evidence(project: (value: T) => unknown) {
    return diagnosticEvidence(current && project(current.value), current?.observedAt, {
      pending, attemptedAt: failure?.attemptedAt, failure: failure?.classification,
    });
  }
  return { current, pending, failure, run, evidence };
}
