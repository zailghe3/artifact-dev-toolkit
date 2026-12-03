"use client";

import { apiRequest } from "@/lib/api-request";
import { runnerAuthEnvironmentReceipt, type RunnerAuthEnvironmentDiagnostics } from "@/lib/codex-runner-operational-contract";
import { DiagnosticDetails, DiagnosticFields, DiagnosticResult } from "./DiagnosticSection";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { PendingButtonContent } from "./PendingButtonContent";
import { buttonStyles } from "./Ui";
import { useDiagnosticRequest } from "./useDiagnosticRequest";

const fields = [
  ["runnerReachable", "Runner reachable"], ["codexAppServerReady", "Codex App Server ready"],
  ["codexVersionMatchesExpected", "Expected Codex version"], ["codexNativeLibc", "Native libc"],
  ["systemCaBundlePresent", "System CA bundle"], ["httpProxyConfigured", "HTTP proxy configured"],
  ["httpsProxyConfigured", "HTTPS proxy configured"], ["allProxyConfigured", "ALL proxy configured"],
  ["noProxyConfigured", "NO_PROXY configured"], ["dnsResolution", "DNS resolution"],
  ["ipv4Available", "IPv4 available"], ["ipv6Available", "IPv6 available"], ["ipv4TcpConnectivity", "IPv4 TCP connectivity"],
  ["ipv6TcpConnectivity", "IPv6 TCP connectivity"], ["ipv4TlsConnectivity", "IPv4 TLS connectivity"],
  ["ipv6TlsConnectivity", "IPv6 TLS connectivity"], ["codexHomeReadable", "Codex home readable"],
  ["codexHomeWritable", "Codex home writable"], ["codexVersion", "Codex version"], ["customCaSource", "Custom CA source"],
] satisfies [keyof RunnerAuthEnvironmentDiagnostics, string][];

function display(value: unknown) {
  return typeof value === "boolean" ? value ? "Yes" : "No" : typeof value === "string" ? value.replaceAll("_", " ") : "Unknown";
}

function safeReport({ appServerStartup, ...data }: RunnerAuthEnvironmentDiagnostics) {
  const fields = Object.entries(data).filter(([name]) => name !== "summary");
  return { ...Object.fromEntries(fields), appServerStartup: appServerStartup && {
    category: appServerStartup.category, elapsedMs: appServerStartup.elapsedMs,
    exitCode: appServerStartup.exitCode, signal: appServerStartup.signal,
  } };
}

export function useCodexRunnerAdvancedDiagnostics() {
  const query = useDiagnosticRequest<RunnerAuthEnvironmentDiagnostics>();
  const data = query.current?.value;
  const startup = data?.appServerStartup;
  const storage = data?.storage;
  useDiagnosticEvidence("authEnvironment", query.evidence(safeReport));
  return {
    button: <button type="button" className={buttonStyles.secondary} disabled={query.pending} aria-busy={query.pending}
      onClick={() => void query.run(() => apiRequest("/api/workflow-connections/codex-runner/diagnostics", undefined, undefined,
        { schema: runnerAuthEnvironmentReceipt, maxBytes: 32_768 }), "Runner authentication and environment diagnostics are unavailable.")}>
      <PendingButtonContent pending={query.pending}>{query.pending ? "Gathering…" : "Gather auth/environment diagnostics"}</PendingButtonContent>
    </button>,
    result: <DiagnosticResult pending={query.pending} observedAt={query.current?.observedAt} error={query.failure?.message}
      empty="Authentication and environment details have not been queried.">
      {data && <DiagnosticDetails title="Authentication and environment observations">
        <DiagnosticFields fields={[
          ...fields.map(([key, label]) => [label, display(data[key])] as const),
          ["Device-auth route", data.deviceAuthRoute.responseReceived ? `Response ${data.deviceAuthRoute.status ?? "received"}` : "No response"],
        ]} />
        {storage && <>
          <h3 className="font-semibold">Runner environment storage</h3>
          <DiagnosticFields fields={[
            ["Codex home filesystem", display(storage.codexHomeFilesystemClass)], ["SQLite home filesystem", display(storage.sqliteHomeFilesystemClass)],
            ["SQLite home access", storage.sqliteHomeReadable && storage.sqliteHomeWritable ? "Readable / writable" : "Unavailable"],
            ["/tmp runtime storage", storage.tmpWritable ? "Writable" : "Unavailable"], ["/run mount", storage.runMounted ? "Mounted" : "Unknown"],
            ["Backup destination", storage.backupDirectoryState === "not_initialized" ? "Not initialized"
              : storage.backupDirectoryReadable && storage.backupDirectoryWritable ? "Readable / writable" : "Unavailable"],
          ]} />
          {storage.reason && <p role="alert">{display(storage.reason)}</p>}
        </>}
        {startup && <>
          <h3 className="font-semibold">App Server startup</h3>
          <DiagnosticFields fields={[
            ["Category", display(startup.category)], ["Elapsed", `${startup.elapsedMs} ms`],
            ["Exit code", startup.exitCode ?? "Unknown"], ["Signal", startup.signal ?? "None"],
          ]} />
          {startup.stderrTail.length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{startup.stderrTail.join("\n")}</pre>}
        </>}
      </DiagnosticDetails>}
    </DiagnosticResult>,
  };
}
