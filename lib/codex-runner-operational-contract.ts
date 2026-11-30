import { z } from "zod";
import { readRunnerFailureEvidence } from "../codex-runner/src/runner-failure-contract.ts";

const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const generation = z.string().max(64);
const failure = z.looseObject({}).transform(readRunnerFailureEvidence).refine(value => Boolean(value.failureCause));
const hardRestart = z.strictObject({
  attempted: z.boolean(),
  succeeded: z.boolean(),
  reason: z.enum(["not_configured", "request_failed"]).optional(),
  failure: failure.optional(),
}).refine(value => {
  if (value.failure && value.reason !== "request_failed") return false;
  if (value.succeeded) return value.attempted && value.reason === undefined;
  return value.attempted ? value.reason === "request_failed" : value.reason !== "request_failed";
});

const executor = z.strictObject({
  healthy: z.boolean(),
  generation,
  activeExecutionId: generation.nullable(),
  activity: z.strictObject({
    category: z.enum(["model", "tool", "interaction"]),
    count: z.int().min(0).max(1_000_000),
    lastActivityAt: timestamp,
    startedAt: timestamp,
    durationMs: z.int().min(0).max(7_200_000),
  }).nullable(),
  boundary: z.literal("container"),
}).refine(value => (value.activeExecutionId === null) === (value.activity === null));

export const runnerControlStatusSchema = z.strictObject({
  emergencyStopped: z.boolean(),
  stoppedGeneration: generation.min(1).optional(),
  updatedAt: timestamp,
  hardRestart,
  role: z.enum(["integrated", "controller"]),
  executor: executor.nullable(),
  executorFailure: failure.optional(),
}).refine(value => !value.executorFailure || value.role === "controller" && value.executor === null);

export const runnerControlActionSchema = z.strictObject({ action: z.enum(["emergency-stop", "resume"]) });
export type RunnerControlStatus = z.infer<typeof runnerControlStatusSchema>;

const backupId = z.string().regex(/^b-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/);
const backup = z.strictObject({
  backupId,
  createdAt: timestamp,
  runnerVersion: z.string().max(64),
  codexVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  databases: z.array(z.strictObject({
    filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:sqlite|db)$/i),
    size: z.int().min(0).max(17_179_869_184),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(64).refine(databases => new Set(databases.map(database => database.filename)).size === databases.length),
});
const filesystem = z.enum(["local", "network", "unknown"]);
export const runnerSqliteStorageSchema = z.strictObject({
  status: z.strictObject({
    separateSqliteHomeConfigured: z.boolean(),
    sqliteFilesystemClass: filesystem,
    sqliteHomeReadable: z.boolean(),
    sqliteHomeWritable: z.boolean(),
    codexHomeFilesystemClass: filesystem,
    backupDirectoryAvailable: z.boolean(),
    backupDirectoryWritable: z.boolean(),
    lastSuccessfulBackupAt: timestamp.optional(),
    lastBackupFailureCategory: z.enum([
      "no_sqlite_databases", "sqlite_backup_failed", "backup_verification_failed", "sqlite_backup_insufficient_space",
    ]).optional(),
    lastBackupFailure: failure.optional(),
    latestBackupId: backupId.optional(),
    retainedBackupCount: z.int().min(0).max(365),
    retention: z.int().min(1).max(365),
    omittedBackupSets: z.strictObject({ unreadable: z.int().min(0), invalid: z.int().min(0) }).optional(),
    operation: z.enum(["idle", "backup", "restore"]),
    warning: z.enum(["network_filesystem_unsupported_for_sqlite", "sqlite_home_not_separated", "restore_recovery_required"]).optional(),
  }),
  backups: z.array(backup).max(365),
});

export const runnerSqliteBackupReceiptSchema = z.strictObject({ backup });
const restoreReceipt = z.strictObject({ backupId, rollbackOccurred: z.literal(false) });
export const runnerSqliteBackupSelectionSchema = z.union([z.literal("latest"), backupId]);
export function runnerSqliteRestoreReceiptSchema(selection: string) {
  return restoreReceipt.refine(receipt => selection === "latest" || receipt.backupId === selection);
}

export const runnerSqliteActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("backup") }),
  z.strictObject({ action: z.literal("restore"), backupId: runnerSqliteBackupSelectionSchema }),
]);
export type RunnerSqliteBackup = z.infer<typeof backup>;
export type RunnerSqliteStorage = z.infer<typeof runnerSqliteStorageSchema>;


const codexTestFailureReason = z.enum([
  "codex_not_connected", "app_server_unavailable", "thread_start_failed", "turn_start_failed", "turn_failed",
  "timeout", "unexpected_output", "unexpected_tool_activity", "test_in_progress",
]);
export const codexTestResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), durationMs: z.int().min(0).max(60_000) }),
  z.strictObject({ ok: z.literal(false), reason: codexTestFailureReason, evidence: failure.optional() }),
]);
export type CodexTestFailureReason = z.infer<typeof codexTestFailureReason>;
export type CodexTestResult = z.infer<typeof codexTestResultSchema>;

const connectivity = z.enum(["ok", "timeout", "failed", "unavailable"]);
const probeFailure = z.enum([
  "network_unreachable", "address_unavailable", "connection_refused", "connection_reset",
  "certificate", "tls_protocol", "timeout", "other",
]);

export const runnerAuthEnvironmentReceipt = z.strictObject({
  runnerReachable: z.literal(true),
  codexAppServerReady: z.boolean(),
  codexVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  codexVersionMatchesExpected: z.boolean(),
  codexNativeLibc: z.enum(["glibc", "musl", "unknown"]),
  codexAddressPolicyApplies: z.boolean().nullable(),
  customCaSource: z.enum(["none", "codex_ca_certificate", "ssl_cert_file"]),
  customCaFileReadable: z.boolean().optional(),
  systemCaBundlePresent: z.boolean(),
  systemCaBundleReadable: z.boolean(),
  systemCaBundleNonEmpty: z.boolean(),
  httpProxyConfigured: z.boolean(),
  httpsProxyConfigured: z.boolean(),
  allProxyConfigured: z.boolean(),
  noProxyConfigured: z.boolean(),
  dnsResolution: z.enum(["ok", "failed"]),
  ipv4Available: z.boolean(),
  ipv6Available: z.boolean(),
  systemResolverFirstFamily: z.enum(["ipv4", "ipv6", "none"]),
  runnerAddressPolicy: z.enum(["system_default", "ipv4_preferred"]),
  runnerAddressPolicyEffective: z.boolean().nullable(),
  kernelIpv6Disabled: z.boolean(),
  ipv4TcpConnectivity: connectivity,
  ipv6TcpConnectivity: connectivity,
  ipv4TlsConnectivity: connectivity,
  ipv6TlsConnectivity: connectivity,
  ipv4TcpFailureReason: probeFailure.optional(),
  ipv6TcpFailureReason: probeFailure.optional(),
  ipv4TlsFailureReason: probeFailure.optional(),
  ipv6TlsFailureReason: probeFailure.optional(),
  deviceAuthRoute: z.strictObject({ responseReceived: z.boolean(), status: z.int().min(100).max(599).optional() }),
  codexHomeReadable: z.boolean(),
  codexHomeWritable: z.boolean(),
  appServerStartup: z.strictObject({
    category: z.enum(["ready", "spawn_failed", "process_exited", "initialize_timeout", "initialize_rpc_error",
      "stdin_failure", "stdout_closed", "unknown"]),
    elapsedMs: z.int().min(0).max(3_600_000),
    exitCode: z.int().min(0).max(255).optional(),
    signal: z.string().regex(/^SIG[A-Z0-9]{1,12}$/).optional(),
    stderrTail: z.array(z.string().max(512).refine(value => !/[\r\n]/.test(value))).max(12),
  }).optional(),
  storage: z.strictObject({
    codexHomeFilesystemClass: filesystem,
    sqliteHomeConfigured: z.boolean(),
    sqliteHomeFilesystemClass: filesystem,
    sqliteHomeReadable: z.boolean(),
    sqliteHomeWritable: z.boolean(),
    tmpWritable: z.boolean(),
    runMounted: z.boolean(),
    backupDirectoryReadable: z.boolean(),
    backupDirectoryWritable: z.boolean(),
    backupDirectoryState: z.enum(["ready", "not_initialized", "unavailable"]).optional(),
    reason: z.literal("network_filesystem_unsupported_for_sqlite").optional(),
  }).optional(),
  summary: z.array(z.string()),
}).refine(value => value.customCaSource === "none" ? value.customCaFileReadable === undefined : value.customCaFileReadable !== undefined);

export type RunnerAuthEnvironmentDiagnostics = z.infer<typeof runnerAuthEnvironmentReceipt>;
