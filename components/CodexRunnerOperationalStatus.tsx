"use client";
import type {RunnerFailureDetails,RunnerManagedRepositoryDescriptor} from "@/lib/codex-runner-client";
import { diagnosticEvidence, diagnosticFailure, DIAGNOSTIC_COLLECTION_LIMIT } from "@/lib/diagnostic-reports";
import { DiagnosticActions, DiagnosticDetails, DiagnosticResult } from "./DiagnosticSection";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { useCodexRunnerAdvancedDiagnostics } from "./CodexRunnerAdvancedDiagnostics";
import { useCodexRunnerTestDiagnostic } from "./CodexRunnerTestDiagnostic";
import { diagnosticApiFailure, useDiagnosticRequest } from "./useDiagnosticRequest";
import { WorkflowOperationDetails } from "./WorkflowProviderDiagnosticsView";
import { failureCauseLabel } from "@/lib/failure-cause-label";

import {apiErrorMessage,apiRequest,ApiRequestError} from "@/lib/api-request";
import {runnerSqliteBackupReceiptSchema,runnerSqliteRestoreReceiptSchema,runnerSqliteStorageSchema} from "@/lib/codex-runner-operational-contract";
import {useCallback,useEffect,useRef,useState} from "react";
import {LocalizedTime} from "./LocalizedTime";
import {PendingButtonContent} from "./PendingButtonContent";
import {buttonStyles} from "./Ui";
import type {RunnerEnvironmentDescriptor,RunnerJobList,RunnerJobSummary,RunnerWorkspaceDiagnostics,RunnerSandboxDiagnostics,RunnerSqliteStorage} from "@/lib/codex-runner-client";
import type {useRunnerControl} from "./DiagnosticsObservations";
import type {SafeCodexConnectionStatus} from "@/lib/codex-runner-status";
import {EXPECTED_RUNNER_RELEASE} from "@/lib/codex-runner-release";
import {evaluateRunnerCompatibility,shortBuildRevision} from "@/lib/codex-runner-compatibility";

export type OperationalLoadState=
 | {status:"not-requested"}
 | {status:"loading"}
 | {status:"loaded";data:RunnerJobList;confirmedAt:string}
 | {status:"unavailable";error?:string;previous?:RunnerJobList;confirmedAt?:string;attemptedAt?:string;failure?:ReturnType<typeof diagnosticApiFailure>};
export function operationalRefreshScope(kind:"manual"|"poll"){return kind==="manual"?["jobs","diagnostics","control"] as const:["jobs"] as const}

const storageEndpoint="/api/workflow-connections/codex-runner/sqlite-storage";
const storageFailures: Record<string,string> = {
 runner_busy: "Runner work or maintenance is active. Query storage after it finishes.",
 backup_not_found: "That completed backup is no longer available. Query storage before another action.",
 invalid_backup: "The selected backup failed integrity validation.",
 sqlite_backup_failed: "The Runner could not create a consistent backup.",
 sqlite_backup_insufficient_space: "Local SQLite storage has insufficient free space for a consistent backup snapshot.",
 app_server_shutdown_unconfirmed: "App Server shutdown could not be confirmed. The Runner remains in maintenance.",
 restore_failed_rolled_back: "Restore failed. The Runner restored the pre-restore SQLite state.",
 restore_rollback_failed: "Restore rollback could not be completed. The Runner remains in maintenance.",
 storage_operation_result_unknown: "The Runner did not confirm the result.",
 sqlite_home_not_configured: "A separate local CODEX_SQLITE_HOME is required for recovery operations.",
};
const activeStates=new Set(["queued","running","cancelling"]);
const labels={queued:"Starting",running:"Running",cancelling:"Cancelling",completed:"Completed",failed:"Failed",cancelled:"Cancelled"} as const;

function JobCard({job,current=false,matching=false}:{job:RunnerJobSummary;current?:boolean;matching?:boolean}){
 return <article className={`adt-panel ${(current||matching)?"border-sky-600 bg-sky-50 dark:border-orange-400 dark:bg-slate-900":""}`}>
  <div className="flex flex-wrap items-center justify-between gap-2"><code className="break-all text-sm">{job.jobId}</code><span className="rounded-full border px-2 py-1 text-sm font-semibold">{labels[job.state]}</span></div>
  {matching&&<p className="mt-2 font-bold">Matches this Workflow attempt</p>}
  <dl className="mt-3 grid grid-cols-1 gap-1 text-sm sm:grid-cols-[auto_1fr] sm:gap-x-4">
   <dt>Environment</dt><dd><code>{job.environmentKey}</code></dd><dt>Created</dt><dd><LocalizedTime value={job.createdAt}/></dd>
   <dt>Last updated</dt><dd><LocalizedTime value={job.updatedAt}/></dd>
   {job.reason&&<><dt>Failure reason</dt><dd>{failureCauseLabel(job.reason)}</dd></>}
  </dl>
  {job.diagnostic&&<WorkflowOperationDetails
   diagnostic={{component:"codex_runner",operation:job.state==="cancelling"||job.state==="cancelled"?"provider_cancel":"provider_poll",runner:job.diagnostic}}/>}
 </article>
}

export function CodexRunnerOperationalView({state,expectedDigest}:{state:OperationalLoadState;expectedDigest?:string}){
 if(state.status==="not-requested")return <p className="mt-4 text-sm text-slate-600 dark:text-slate-300">Recent work has not been queried.</p>;
 if(state.status==="loading")return <p role="status" className="min-w-0">Checking current Runner work…</p>;
 const data=state.status==="loaded"?state.data:state.previous;
 if(!data)return <p role="alert" className="mt-6 rounded border border-red-600 p-3">{state.status==="unavailable"&&state.error?state.error:"Runner operational status is unavailable."} Current Runner job state is unknown.</p>;
 const stale=state.status==="unavailable",active=data.capacity.activeJobId?data.jobs.find(job=>job.jobId===data.capacity.activeJobId):undefined,recent=data.jobs.filter(job=>!activeStates.has(job.state)),match=expectedDigest?data.jobs.find(job=>job.idempotencyDigest===expectedDigest):undefined;
 return <>
  {stale&&<p role="alert" className="mt-6 rounded border border-amber-600 p-3"><strong>Current Runner state is unknown.</strong> The information below is stale and was last confirmed {state.confirmedAt?<LocalizedTime value={state.confirmedAt}/>:"at an unknown time"}. {state.error&&<> {state.error}</>}</p>}
  {expectedDigest&&!match&&<p className="rounded border p-3">No matching Runner record was found in the available history. This does not establish that retry is safe.</p>}
  <div aria-label={stale?"Stale Runner operational information":"Current Runner operational information"}>
   {state.status === "loaded" && <p className="text-xs text-muted-foreground">Jobs observed <LocalizedTime value={state.confirmedAt} />.</p>}
   <section className="mt-2"><h3 className="font-semibold">Current work</h3><div className="mt-3">{active?<JobCard job={active} current matching={active===match}/>:<p className="adt-panel">{stale?"Last confirmed state had no admitted Workflow job.":"Runner is idle. There is no admitted Workflow job."}</p>}</div></section>
   <section className="mt-2"><h3 className="font-semibold">Recent jobs</h3><div className="mt-3 grid gap-3">{recent.length?recent.map(job=><JobCard job={job} matching={job===match} key={job.jobId}/>):<p className="adt-panel">{stale?"No terminal jobs were present in the last confirmed history.":"No terminal jobs are available in the current Runner history."}</p>}</div></section>
  </div>
 </>
}


type SandboxDiagnosticState={state:"available";value:RunnerSandboxDiagnostics}|{state:"unsupported"}|{state:"unavailable";failure?:RunnerFailureDetails};
type WorkspaceItem={environment:RunnerEnvironmentDescriptor;managedRepository?:Pick<RunnerManagedRepositoryDescriptor,"owner"|"repository"|"baseBranch">|null;diagnostics:RunnerWorkspaceDiagnostics|null;workspaceFailure?:RunnerFailureDetails;sandboxDiagnostic:SandboxDiagnosticState};
const sandboxReasonLabels:Record<RunnerSandboxDiagnostics["reason"],string>={ok:"OK",read_only_not_supported:"Read-only fails closed in container-boundary mode",execution_probe_failed:"Container execution probe failed",sandbox_helper_unavailable:"Sandbox helper unavailable",user_namespace_unavailable:"User namespace unavailable",uid_mapping_denied:"UID mapping denied",pid_namespace_unavailable:"PID namespace unavailable",network_namespace_unavailable:"Network namespace unavailable",loopback_configuration_denied:"Loopback configuration denied",proc_unavailable:"/proc prerequisite unavailable",permission_denied:"Permission denied",sandbox_initialization_failed:"Sandbox initialization failed",timeout:"Diagnostic timeout",unknown:"Unknown failure"};
export function WorkspaceSection({ items }: { items: WorkspaceItem[] | null }) {
  return <section className="min-w-0">
    <h3 className="font-semibold">Workspace</h3>
    {items === null ? <p className="mt-3">Workspace diagnostics require a newer Runner.</p> :
      <div className="mt-3 grid gap-4">
        {items.map(({ environment, diagnostics, sandboxDiagnostic, workspaceFailure, managedRepository }) => <article key={environment.key}>
          <h4 className="font-semibold wrap-anywhere">{environment.name}</h4>
          {environment.managedRepository && <>
            <h4 className="mt-2 font-semibold">Repository configuration</h4>
            <dl className="grid min-w-0 gap-x-4 text-sm wrap-anywhere sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
              <dt>Management</dt><dd>Repository Manager</dd>
              <dt>Environment readiness</dt><dd>{!environment.enabled ? "Disabled" : environment.ready ? "Ready" : "Not ready"}</dd>
              <dt>Configured repository</dt><dd>{managedRepository ? <code>{managedRepository.owner}/{managedRepository.repository}</code> : "Unavailable"}</dd>
              <dt>Base branch</dt><dd>{managedRepository ? <code>{managedRepository.baseBranch}</code> : "Unavailable"}</dd>
            </dl>
          </>}
          {environment.readinessFailure?.failureCause &&
            <p>Readiness could not be verified. {failureCauseLabel(environment.readinessFailure.failureCause)}.</p>}
          {environment.managedRepository && <h4 className="mt-3 font-semibold">Local workspace diagnostics</h4>}
          {diagnostics ? <dl className="grid min-w-0 gap-x-4 text-sm wrap-anywhere sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <dt>Filesystem</dt><dd>{diagnostics.filesystemReady ? "Ready" : "Unavailable"}</dd>
            <dt>{environment.managedRepository ? "Git executable" : "Git"}</dt><dd>{diagnostics.gitAvailable ? "Available" : "Unavailable"}</dd>
            <dt>{environment.managedRepository ? "Root checkout" : "Repository"}</dt>
            <dd>{!diagnostics.gitAvailable ? "Checkout status unavailable" : diagnostics.gitRepository ? "Git checkout" :
              environment.managedRepository ? "No checkout (expected for managed roots)" : "Not a Git checkout"}</dd>
            <dt>{environment.managedRepository ? "Root HEAD" : "HEAD"}</dt>
            <dd>{diagnostics.headCommit ? <code>{diagnostics.headCommit.slice(0, 8)}…</code> : "Unavailable"}</dd>
            <dt>{environment.managedRepository ? "Root working tree" : "Working tree"}</dt>
            <dd>{diagnostics.dirty === true ? "Modified" : diagnostics.dirty === false ? "Clean" : "State unavailable"}</dd>
          </dl> : <p className="mt-2 text-sm">{workspaceFailure?.failureCause ? failureCauseLabel(workspaceFailure.failureCause) :
            workspaceFailure ? "Workspace diagnostics are unavailable." : "Workspace diagnostics require a newer Runner."}</p>}
          {environment.managedRepository ?
            <p className="mt-2 text-sm">Repository Manager keeps Git control state separately and prepares task worktrees on demand. Root HEAD and working-tree status describe only the workspace root.</p> :
            diagnostics && (!diagnostics.gitAvailable ?
              <p className="mt-2 text-sm">Git is unavailable in this Runner.</p> :
              !diagnostics.gitRepository &&
              <p className="mt-2 text-sm">Repository-aware operations are unavailable in this workspace.</p>)}
          <div className="mt-3 border-t pt-3">
            {sandboxDiagnostic.state === "available" ? <dl className="grid min-w-0 gap-x-4 text-sm wrap-anywhere sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
              <dt>Local execution sandbox</dt><dd>{sandboxDiagnostic.value.status === "available" ? "Available" : sandboxDiagnostic.value.status === "unavailable" ? "Unavailable" : "Unknown"}</dd>
              <dt>Backend</dt><dd>{sandboxDiagnostic.value.backend === "bubblewrap" ? "Bubblewrap" : sandboxDiagnostic.value.backend === "container" ? "Docker container boundary" : "Unknown"}</dd>
              <dt>Reason</dt><dd>{sandboxReasonLabels[sandboxDiagnostic.value.reason]}</dd>
            </dl> : <p className="text-sm">{sandboxDiagnostic.state === "unsupported" ?
              "Local execution sandbox diagnostics require a newer Runner." :
              "Local execution sandbox diagnostics are currently unavailable."}</p>}
          </div>
        </article>)}
      </div>}
  </section>;
}
function runnerFailure(value?: RunnerFailureDetails, fallback?: string) {
  return diagnosticFailure({ cause: value?.failureCause ?? fallback, secondaryCause: value?.secondaryCause, requestId: value?.incidentId, httpStatus: value?.upstreamHttpStatus });
}

export function CodexRunnerOperationalStatus({ connection, expectedDigest, runnerControl, refresh, readiness }: {
  connection: SafeCodexConnectionStatus; expectedDigest?: string; runnerControl: ReturnType<typeof useRunnerControl>;
  refresh?: React.ReactNode; readiness?: React.ReactNode;
}) {
 const [state, setState] = useState<OperationalLoadState>({ status: "not-requested" });
 const [detailsPending, setDetailsPending] = useState(false);
 const [jobsPending, setJobsPending] = useState(false);
 const detailsInFlight = useRef(false);
 const jobsInFlight = useRef(false);
 const storageInFlight = useRef(false);
 const [storage, setStorage] = useState<RunnerSqliteStorage>();
 const [storageObservedAt, setStorageObservedAt] = useState<string>();
 const [storageFailed, setStorageFailed] = useState<{ at: string; evidence?: ReturnType<typeof diagnosticApiFailure> }>();
 const [storagePending, setStoragePending] = useState(false);
 const [storageMessage, setStorageMessage] = useState<string>();
 const [storageVerified, setStorageVerified] = useState(false);
 const [selectedBackup, setSelectedBackup] = useState("");
 const [recovery, setRecovery] = useState<{ action: "backup" | "restore"; at: string; confirmed?: boolean; failure?: ReturnType<typeof diagnosticApiFailure> }>();
 const workspaceQuery = useDiagnosticRequest<{ workspaces: WorkspaceItem[] }>();
 const workspaces = workspaceQuery.current?.value.workspaces;
 const advanced = useCodexRunnerAdvancedDiagnostics();
 const test = useCodexRunnerTestDiagnostic();

 const refreshJobs = useCallback(async () => {
  if (jobsInFlight.current) return;
  jobsInFlight.current = true;
  setJobsPending(true);
  setState(current => current.status === "loaded" || current.status === "unavailable" ? current : { status: "loading" });
  try {
   const data = await apiRequest<RunnerJobList>("/api/workflow-connections/codex-runner/jobs");
   setState({ status: "loaded", data, confirmedAt: new Date().toISOString() });
  } catch (error) {
   setState(current => ({
    status: "unavailable", attemptedAt: new Date().toISOString(), failure: diagnosticApiFailure(error),
    error: apiErrorMessage(error, "The Runner job list is unavailable."),
    ...(current.status === "loaded" ? { previous: current.data, confirmedAt: current.confirmedAt }
     : current.status === "unavailable" && current.previous ? { previous: current.previous, confirmedAt: current.confirmedAt } : {}),
   }));
  } finally {
   jobsInFlight.current = false;
   setJobsPending(false);
  }
 }, []);
 async function queryDetails() {
  if (detailsInFlight.current) return;
  detailsInFlight.current = true;
  setDetailsPending(true);
  try {
   await Promise.all([
    workspaceQuery.run(() => apiRequest<{ workspaces: WorkspaceItem[] }>("/api/workflow-connections/codex-runner/workspaces"),
     "Runner workspace details are unavailable."),
    runnerControl.query(),
   ]);
  } finally {
   detailsInFlight.current = false;
   setDetailsPending(false);
  }
 }
 async function updateStorage() {
  const next = await apiRequest(storageEndpoint, undefined, undefined, { schema: runnerSqliteStorageSchema, maxBytes: 131_072 });
  setStorage(next);
  setStorageObservedAt(new Date().toISOString());
  setStorageFailed(undefined);
  setStorageVerified(true);
  setSelectedBackup(current => next.backups.some(item => item.backupId === current) ? current : next.backups[0]?.backupId ?? "");
 }
 async function queryStorage() {
  if (storageInFlight.current) return;
  storageInFlight.current = true;
  setStoragePending(true);
  setStorageMessage(undefined);
  try {
   await updateStorage();
  } catch (failure) {
   setStorageVerified(false);
   setStorageFailed({ at: new Date().toISOString(), evidence: diagnosticApiFailure(failure) });
   setStorageMessage(apiErrorMessage(failure, "Storage status is unavailable."));
  } finally {
   storageInFlight.current = false;
   setStoragePending(false);
  }
 }
 const control = runnerControl.current;
 const controlPending = Boolean(runnerControl.action);
 async function controlAction(action: "emergency-stop" | "resume") {
  if (!control || controlPending || control.emergencyStopped !== (action === "resume")) return;
  if (action === "emergency-stop" && !confirm("Emergency stop the Runner and request an executor restart?")) return;
  if (await runnerControl.change(action)) await refreshJobs();
 }
 async function storageAction(action: "backup" | "restore") {
  if (storageInFlight.current || !storageVerified || storage?.status.operation !== "idle") return;
  const backupId = selectedBackup;
  if (action === "restore" && (!backupId || !confirm(
   "Restore this SQLite backup? Current SQLite state will be replaced and Runner execution will temporarily pause. A pre-restore safety snapshot will be attempted.",
  ))) return;

  storageInFlight.current = true;
  setStoragePending(true);
  setStorageFailed(undefined);
  setRecovery({ action, at: new Date().toISOString() });
  setStorageVerified(false);
  setStorageMessage(undefined);
  const input: RequestInit = {
   method: "POST", headers: { "content-type": "application/json" },
   body: JSON.stringify(action === "backup" ? { action } : { action, backupId }),
  };
  try {
   if (action === "backup") {
    await apiRequest(storageEndpoint, input, undefined, { schema: runnerSqliteBackupReceiptSchema, maxBytes: 32_768 });
   } else {
    await apiRequest(storageEndpoint, input, undefined, { schema: runnerSqliteRestoreReceiptSchema(backupId), maxBytes: 32_768 });
   }
   setRecovery({ action, confirmed: true, at: new Date().toISOString() });
   const completed = action === "backup" ? "Backup completed." : "Restore completed and App Server is ready.";
   setStorageMessage(completed);
   try {
    await updateStorage();
   } catch (failure) {
    setStorageFailed({ at: new Date().toISOString(), evidence: diagnosticApiFailure(failure) });
    setStorageMessage(completed + " " + apiErrorMessage(failure, "The updated storage state could not be verified."));
   }
  } catch (error) {
   const at = new Date().toISOString();
   setStorageFailed({ at, evidence: diagnosticApiFailure(error) });
   setRecovery({ action, at, failure: diagnosticApiFailure(error) });
   const code = error instanceof ApiRequestError ? error.code : undefined;
   const message = code && Object.hasOwn(storageFailures, code) ? storageFailures[code] : undefined;
   setStorageMessage(apiErrorMessage(error, "The SQLite operation could not be verified.", "Query storage before another action.", message));
  } finally {
   storageInFlight.current = false;
   setStoragePending(false);
  }
 }
 const known = state.status === "loaded" ? state.data : state.status === "unavailable" ? state.previous : undefined;
 const shouldPoll = Boolean(known?.capacity.activeJobId);
 const compatibility = evaluateRunnerCompatibility(connection.capabilities);
 const statusLabel = (value: string) => value.replaceAll("_", " ").replace(/^./, character => character.toUpperCase());
 useEffect(() => { if (!shouldPoll) return; const timer = setInterval(() => void refreshJobs(), 4000); return () => clearInterval(timer); }, [shouldPoll, refreshJobs]);
 useEffect(() => {
  if (!expectedDigest || state.status !== "not-requested") return;
  const timer = setTimeout(() => void refreshJobs(), 0);
  return () => clearTimeout(timer);
 }, [expectedDigest, state.status, refreshJobs]);

 useDiagnosticEvidence("jobs", diagnosticEvidence(known && {
  active: Boolean(known.capacity.activeJobId), activeJobId: known.capacity.activeJobId ?? undefined,
  workflowAttemptMatched: expectedDigest ? known.jobs.some(job => job.idempotencyDigest === expectedDigest) : undefined,
  omittedCount: Math.max(0, known.jobs.length - DIAGNOSTIC_COLLECTION_LIMIT),
  jobs: known.jobs.slice(0, DIAGNOSTIC_COLLECTION_LIMIT).map(job => ({
   state: job.state, createdAt: job.createdAt, updatedAt: job.updatedAt, jobId: job.jobId,
   failure: diagnosticFailure({ cause: job.diagnostic?.cause ?? job.reason, secondaryCause: job.diagnostic?.secondaryCause,
    requestId: job.diagnostic?.incidentId,
    httpStatus: job.diagnostic?.upstreamHttpStatus, outcome: job.diagnostic?.executionOutcome }),
  })),
 }, state.status === "loaded" || state.status === "unavailable" ? state.confirmedAt : undefined, {
  pending: jobsPending, attemptedAt: state.status === "unavailable" ? state.attemptedAt : undefined,
  failure: state.status === "unavailable" ? state.failure : undefined,
 }));
 useDiagnosticEvidence("workspaces", workspaceQuery.evidence(({ workspaces }) => ({
  omittedCount: Math.max(0, workspaces.length - DIAGNOSTIC_COLLECTION_LIMIT),
  workspaces: workspaces.slice(0, DIAGNOSTIC_COLLECTION_LIMIT).map(item => ({
   enabled: item.environment.enabled, ready: item.environment.ready, managed: Boolean(item.environment.managedRepository),
   repositoryIdentityAvailable: Boolean(item.managedRepository), filesystemReady: item.diagnostics?.filesystemReady,
   gitAvailable: item.diagnostics?.gitAvailable, rootCheckout: item.diagnostics?.gitAvailable ? item.diagnostics.gitRepository : undefined,
   rootHead: item.diagnostics?.headCommit ?? undefined, rootDirty: item.diagnostics?.dirty,
   sandbox: item.sandboxDiagnostic.state === "available" ? item.sandboxDiagnostic.value.status : item.sandboxDiagnostic.state,
    sandboxBackend: item.sandboxDiagnostic.state === "available" ? item.sandboxDiagnostic.value.backend : undefined,
   sandboxReason: item.sandboxDiagnostic.state === "available" ? item.sandboxDiagnostic.value.reason : undefined,
   readinessFailure: runnerFailure(item.environment.readinessFailure), workspaceFailure: runnerFailure(item.workspaceFailure),
  })),
 })));
 const storageStatus = storage?.status;
 useDiagnosticEvidence("runnerStorage", diagnosticEvidence(storageStatus && {
  separateSqliteHomeConfigured: storageStatus.separateSqliteHomeConfigured, sqliteFilesystemClass: storageStatus.sqliteFilesystemClass,
  sqliteHomeReadable: storageStatus.sqliteHomeReadable, sqliteHomeWritable: storageStatus.sqliteHomeWritable,
  codexHomeFilesystemClass: storageStatus.codexHomeFilesystemClass, backupDirectoryAvailable: storageStatus.backupDirectoryAvailable,
  backupDirectoryWritable: storageStatus.backupDirectoryWritable, lastSuccessfulBackupAt: storageStatus.lastSuccessfulBackupAt,
  lastBackupFailureCategory: storageStatus.lastBackupFailureCategory, lastBackupFailure: runnerFailure(storageStatus.lastBackupFailure),
  retainedBackupCount: storageStatus.retainedBackupCount, retention: storageStatus.retention,
  omittedBackupSets: storageStatus.omittedBackupSets, operation: storageStatus.operation, warning: storageStatus.warning,
  backupCount: storage.backups.length,
 }, storageObservedAt, { pending: storagePending, attemptedAt: storageFailed?.at, failure: storageFailed?.evidence }));
 useDiagnosticEvidence("runnerRecovery", diagnosticEvidence(recovery?.confirmed ? { action: recovery.action, confirmed: true } : undefined,
  recovery?.confirmed ? recovery.at : undefined, {
   pending: storagePending && Boolean(recovery && recovery.confirmed === undefined && !storageFailed),
   attemptedAt: recovery && !recovery.confirmed ? recovery.at : undefined, failure: recovery?.failure,
  }));

 return <>
  <DiagnosticActions title="Read-only Runner queries">
    {refresh}
    <button type="button" className={buttonStyles.secondary} onClick={() => void queryDetails()} disabled={detailsPending} aria-busy={detailsPending}>
      <PendingButtonContent pending={detailsPending}>{detailsPending ? "Querying…" : "Query operational details"}</PendingButtonContent>
    </button>
    <button type="button" className={buttonStyles.secondary} onClick={() => void refreshJobs()} disabled={jobsPending} aria-busy={jobsPending}>
      <PendingButtonContent pending={jobsPending}>{jobsPending ? "Loading…" : "Load recent jobs"}</PendingButtonContent>
    </button>
    <button type="button" className={buttonStyles.secondary} onClick={() => void queryStorage()} disabled={storagePending} aria-busy={storagePending}>
      <PendingButtonContent pending={storagePending}>{storagePending ? "Querying…" : "Query storage & recovery"}</PendingButtonContent>
    </button>
    {advanced.button}
  </DiagnosticActions>
  <DiagnosticActions title="Active functional test">{test.button}</DiagnosticActions>
  {readiness}
  {test.result}
  {advanced.result}
  <DiagnosticResult pending={workspaceQuery.pending} error={workspaceQuery.failure?.message} observedAt={workspaceQuery.current?.observedAt}
    empty="Workspace detail has not been queried.">
    {workspaces !== undefined && <DiagnosticDetails title="Workspace and repository observations"><WorkspaceSection items={workspaces} /></DiagnosticDetails>}
  </DiagnosticResult>
  <DiagnosticDetails title="Compatibility and build details">
    {connection.capabilities ? <dl className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-[auto_1fr]">
      <dt>Protocol</dt><dd>{connection.capabilities.protocolVersion} · {statusLabel(compatibility.protocol)}</dd>
      <dt>Runner release</dt><dd>{connection.capabilities.releaseMetadata === "legacy" ? "Unknown (legacy evidence)" : `${connection.capabilities.runnerRevision} · ${statusLabel(compatibility.runnerRevision)}`}</dd>
      <dt>Expected release</dt><dd>{EXPECTED_RUNNER_RELEASE.runnerRevision}</dd>
      <dt>Codex CLI</dt><dd>{connection.capabilities.releaseMetadata === "current" ? connection.capabilities.codexVersion : "Unknown (legacy evidence)"} · {statusLabel(compatibility.codexVersion)}</dd>
      <dt>Build identity</dt><dd><code>{shortBuildRevision(connection.capabilities.runnerVersion)}</code></dd>
    </dl> : <p>Compatibility/version status unknown.</p>}
  </DiagnosticDetails>
  <CodexRunnerOperationalView state={state} expectedDigest={expectedDigest}/>
  <DiagnosticResult pending={storagePending} observedAt={storageObservedAt} error={storageFailed ? storageMessage : undefined}
    empty="Runner storage has not been queried." />
  <section className={`mt-4 rounded border p-4 ${control?.emergencyStopped ? "border-red-600 bg-red-50 dark:bg-slate-950" : ""}`}>
    <h3 className="font-semibold">Execution control maintenance</h3>
    <p className="mt-2"><b>Emergency stop:</b> {control ? control.emergencyStopped ? "ACTIVE" : "Clear" : "Not verified"} · <b>Executor:</b> {control?.executor ? control.executor.healthy ? "Healthy" : "Unhealthy" : control?.role === "integrated" ? "Integrated mode" : "Not verified"}</p>
    {control?.hardRestart.failure?.failureCause&&<p className="mt-2">{failureCauseLabel(control.hardRestart.failure.failureCause)}
      {control.hardRestart.failure.upstreamHttpStatus!==undefined&&` (HTTP ${control.hardRestart.failure.upstreamHttpStatus})`}</p>}
    {control?.executorFailure?.failureCause && <p className="mt-2">Executor status could not be verified. {failureCauseLabel(control.executorFailure.failureCause)}
      {control.executorFailure.upstreamHttpStatus !== undefined && ` (HTTP ${control.executorFailure.upstreamHttpStatus})`}.
      {control.executorFailure.incidentId && <> Reference {control.executorFailure.incidentId}.</>}</p>}
    {control && runnerControl.observedAt && <p className="text-xs text-muted-foreground">Control observed <LocalizedTime value={runnerControl.observedAt} />.</p>}
    {runnerControl.failure && !controlPending && <p role="alert" className="mt-2">{runnerControl.failure}</p>}
    {!control && runnerControl.lastConfirmed && <p className="mt-2 text-sm">Last confirmed emergency stop was {runnerControl.lastConfirmed.value.emergencyStopped ? "active" : "clear"} at <LocalizedTime value={runnerControl.lastConfirmed.observedAt} />. This observation is historical.</p>}
    {runnerControl.uncertain && !runnerControl.failure && !controlPending && <p role="status" className="mt-2">The control operation outcome is unknown. Refresh the Runner observation or query operational details to verify the current state.</p>}
    {!control && !runnerControl.uncertain && !runnerControl.failure && !controlPending && <p className="mt-2 text-sm">Refresh the Runner observation or query operational details to verify execution controls.</p>}
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" className={buttonStyles.danger} disabled={!control || control.emergencyStopped} aria-busy={runnerControl.action === "emergency-stop"} onClick={() => void controlAction("emergency-stop")}>
        <PendingButtonContent pending={runnerControl.action === "emergency-stop"}>{runnerControl.action === "emergency-stop" ? "Stopping…" : "Emergency Stop Runner"}</PendingButtonContent>
      </button>
      <button type="button" className={buttonStyles.secondary} disabled={!control || !control.emergencyStopped} aria-busy={runnerControl.action === "resume"} onClick={() => void controlAction("resume")}>
        <PendingButtonContent pending={runnerControl.action === "resume"}>{runnerControl.action === "resume" ? "Resuming…" : "Resume Runner"}</PendingButtonContent>
      </button>
    </div>
  </section>
  {storage&&<section className="min-w-0"><h3 className="font-bold">Storage & recovery maintenance</h3>{!storageVerified&&<p role="status">The displayed storage details are from the last successful query.</p>}<p className="mt-2 text-sm">Separate SQLite home: {storage.status.separateSqliteHomeConfigured?"Configured":"Not configured"} · Filesystem: {statusLabel(storage.status.sqliteFilesystemClass)} · Writable: {storage.status.sqliteHomeWritable?"Yes":"No"}</p>{storage.status.omittedBackupSets&&<p role="status" className="mt-2 text-sm">Backups omitted from the list: {storage.status.omittedBackupSets.invalid} invalid and {storage.status.omittedBackupSets.unreadable} unreadable.</p>}
    {storage.status.lastBackupFailure&&<p role="status" className="mt-2 text-sm">
     {failureCauseLabel(storage.status.lastBackupFailure.failureCause??"sqlite_backup_failed")}.
     {storage.status.lastBackupFailure.secondaryCause&&<> {failureCauseLabel(storage.status.lastBackupFailure.secondaryCause)}.</>}
    </p>}
    <label className="mt-3 block text-sm font-bold">Completed backup<select className="adt-field mt-1 max-w-sm" value={selectedBackup} disabled={!storage.backups.length||storagePending} onChange={event=>setSelectedBackup(event.target.value)}>{storage.backups.length?storage.backups.map(backup=><option key={backup.backupId} value={backup.backupId}>{backup.createdAt}</option>):<option value="">No completed backups</option>}</select></label><div className="mt-3 flex flex-wrap gap-2"><button type="button" className={buttonStyles.secondary} disabled={!storageVerified||storagePending||storage.status.operation!=="idle"} aria-busy={storagePending} onClick={()=>void storageAction("backup")}><PendingButtonContent pending={storagePending}>{storagePending?"Backing up…":"Back up now"}</PendingButtonContent></button><button type="button" className={buttonStyles.danger} disabled={!storageVerified||storagePending||!storage.backups.length||storage.status.operation!=="idle"} aria-busy={storagePending} onClick={()=>void storageAction("restore")}><PendingButtonContent pending={storagePending}>{storagePending?"Restoring…":"Restore backup"}</PendingButtonContent></button></div></section>}
  {storageMessage && !storageFailed && <p role="status">{storageMessage}{recovery?.confirmed && <> <LocalizedTime value={recovery.at} />.</>}</p>}
 </>
}
