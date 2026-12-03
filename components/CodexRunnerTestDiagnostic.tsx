"use client";

import { buttonStyles } from "./Ui";
import { DiagnosticResult } from "./DiagnosticSection";
import { PendingButtonContent } from "./PendingButtonContent";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { useDiagnosticRequest } from "./useDiagnosticRequest";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import { codexTestResultSchema, type CodexTestResult, type CodexTestFailureReason } from "@/lib/codex-runner-operational-contract";
import { diagnosticFailure } from "@/lib/diagnostic-reports";
import { failureCauseLabel } from "@/lib/failure-cause-label";

const failures: Record<CodexTestFailureReason, string> = {
  codex_not_connected: "Connect ChatGPT before testing Codex.",
  app_server_unavailable: "Codex App Server is unavailable.",
  thread_start_failed: "Codex could not start the isolated test.",
  turn_start_failed: "Codex could not start the model turn.",
  turn_failed: "The Codex model turn failed.",
  timeout: "The Codex test timed out.",
  unexpected_output: "Codex returned an unexpected response.",
  unexpected_tool_activity: "Codex attempted tool activity; the test was stopped.",
  test_in_progress: "A Codex test is already in progress.",
};

export function useCodexRunnerTestDiagnostic() {
  const test = useDiagnosticRequest<CodexTestResult>();
  function run() {
    return test.run(() => apiRequest("/api/workflow-connections/codex-runner/test",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, undefined,
      { schema: codexTestResultSchema, maxBytes: 32_768 }), "Codex test is unavailable.", {
      errorMessage: error => apiErrorMessage(error, "Codex test is unavailable.", "Verify Runner status before testing again."),
    });
  }

  useDiagnosticEvidence("codexTest", test.evidence(result => result.ok ? {
    ok: true, durationMs: result.durationMs,
  } : {
    ok: false, reason: result.reason,
    failure: result.evidence && diagnosticFailure({ cause: result.evidence.failureCause,
      requestId: result.evidence.incidentId, httpStatus: result.evidence.upstreamHttpStatus }),
  }));
  const last = test.current?.value;
  const message = last?.ok ? `Codex test passed · ${(last.durationMs / 1000).toFixed(1)} s`
    : last ? failures[last.reason] + (last.evidence?.failureCause ? ` ${failureCauseLabel(last.evidence.failureCause)}.` : "") : undefined;
  return {
    button: <button type="button" className={buttonStyles.secondary} disabled={test.pending} aria-busy={test.pending} onClick={() => void run()}>
      <PendingButtonContent pending={test.pending}>{test.pending ? "Testing Codex…" : "Test Codex"}</PendingButtonContent>
    </button>,
    result: <div className="grid gap-1">
      <h3 className="font-semibold">Codex functional test</h3>
      <DiagnosticResult pending={test.pending} observedAt={test.current?.observedAt} error={test.failure?.message}
        empty="Runs a bounded model turn only when requested.">
        {message && <p role="status">{test.pending || test.failure ? "Last result: " : ""}{message}</p>}
      </DiagnosticResult>
    </div>,
  };
}

export function CodexRunnerTestDiagnostic() {
  const { button, result } = useCodexRunnerTestDiagnostic();
  return <>{button}{result}</>;
}
