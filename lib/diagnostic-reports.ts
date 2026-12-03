import { z } from "zod";
import { executionFailureCauseSchema, executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { knowledgeFailureSchema, knowledgeIndexStatusSchema } from "../adt-runtime/src/knowledge-search-contract.ts";
import { fileFailureCodes } from "../adt-runtime/src/file-contract.ts";
import { jobFailureReasons, runnerFailureCauses } from "../codex-runner/src/runner-failure-contract.ts";
import { codexTestResultSchema, runnerAuthEnvironmentReceipt, runnerSqliteStorageSchema } from "./codex-runner-operational-contract.ts";
import { infrastructureFreshnessUnknownReasons } from "./infrastructure-freshness.ts";
import { runtimeManagementDiagnosticSchema } from "../adt-runtime/src/runtime-control-contract.ts";

const state = z.enum(["healthy", "degraded", "failed", "not-configured", "unknown", "pending"]);
const sha = z.string().regex(/^[0-9a-f]{7,64}$/i).optional();
const base = { observedAt: z.string().datetime(), state };
const observedBoolean = z.union([z.boolean(), z.literal("unknown")]);
const readiness = z.enum(["available", "unavailable", "not_verified"]);

const inputSchema = z.discriminatedUnion("domain", [
  z.object({ domain: z.literal("authentication-access"), ...base, repositoryMatch: z.enum(["match", "mismatch", "unknown"]), authorization: z.enum(["authorized", "denied", "temporarily_unavailable", "not_checked"]), installation: z.enum(["detected", "missing", "unavailable", "unknown"]), contentsRead: z.enum(["granted", "denied", "unknown"]), contentsWrite: z.enum(["granted", "denied", "unknown"]) }).strict(),
  z.object({ domain: z.literal("artifact-library"), ...base, repository: z.string().max(256), branch: z.string().max(256), repositoryRevision: sha,
    catalogue: z.enum(["fresh", "stale", "missing", "degraded", "corrupt", "unavailable"]), cacheRevision: sha, cacheRevisionMatches: observedBoolean.optional(),
    snapshotIntegrity: z.enum(["verified", "inspection_limited"]).optional(), cacheRefresh: z.enum(["completed", "failed", "deferred", "in_progress"]).optional(),
    cacheRefreshReason: z.enum(["automatic_refresh_budget", "cache_refresh_unavailable", "rate_limited", "repository_unavailable"]).optional(),
    cacheRefreshedAt: z.string().datetime().optional(), artifactCount: z.number().int().nonnegative().optional(),
    validation: z.enum(["not_run", "valid", "invalid", "unavailable"]), validCount: z.number().int().nonnegative().optional(),
    invalidCount: z.number().int().nonnegative().optional(), validationCodes: z.array(z.string().regex(/^[a-z0-9_.-]{1,80}$/i)).max(20),
    omittedErrorCount: z.number().int().nonnegative().max(100000).optional() }).strict(),
  z.object({ domain: z.literal("application-control-plane"), ...base, deployedRevision: sha, pullRequest: z.number().int().positive().optional(), deployedAt: z.string().datetime().optional(), freshness: z.enum(["current", "superseded", "unknown"]), workerRevision: sha, runtimeRevision: sha, runnerRevision: sha }).strict(),
  z.object({ domain: z.literal("adt-runtime"), ...base, infrastructureReadiness: readiness.optional(), managementReadiness: readiness.optional(), workflowStorageReadiness: readiness.optional(), executionPath: z.enum(["observed", "authorization_required", "unavailable"]).optional(), managementDiagnostic: runtimeManagementDiagnosticSchema.optional(), managementObservedAt: z.string().datetime().optional(), configured: z.boolean(), reachable: z.boolean(), authenticationAccepted: z.boolean().nullable(), protocolCompatible: z.boolean(), openaiAgents: z.boolean(), langgraphGraph: z.boolean(), adrianSecurity: z.boolean(), adrianSecurityTest: z.boolean(), wrappingKeyCompatible: z.boolean(), elapsedMs: z.number().int().nonnegative().max(60000), runtimeRevision: sha, runtimeFreshness: z.enum(["current", "superseded", "unknown"]), runtimeReleaseRevision: z.number().int().positive().max(1000000).optional(), expectedRuntimeReleaseRevision: z.number().int().positive().max(1000000).optional(), httpStatus: z.number().int().min(100).max(599).optional() }).strict(),
  z.object({ domain: z.literal("codex-runner"), ...base, connection: z.enum(["configuration-missing", "unavailable", "update-required", "disconnected", "waiting", "connected"]), protocol: z.enum(["compatible", "incompatible", "unknown"]), runnerRelease: z.enum(["current", "update_available", "runner_newer_than_adt", "unknown"]), codexVersion: z.enum(["current", "mismatch", "unknown"]), runnerBuild: sha, controlObservedAt: z.string().datetime().optional(), emergencyStop: observedBoolean, executorHealthy: observedBoolean, codexCliReady: observedBoolean.optional(), deviceAuthSupported: observedBoolean.optional(), jobExecutionSupported: observedBoolean.optional(), chatGptAuthenticated: observedBoolean.optional() }).strict(),
]);

export type SafeDiagnosticReportInput = z.input<typeof inputSchema>;
export type SafeDiagnosticReport = { summary: string; technical: string };
const titles: Record<SafeDiagnosticReportInput["domain"], string> = { "authentication-access": "Authentication & access", "artifact-library": "Artifact Library", "application-control-plane": "Application / control plane", "adt-runtime": "ADT Runtime", "codex-runner": "Codex Runner" };

export function buildDiagnosticReport(value: unknown): SafeDiagnosticReport {
  const input = inputSchema.parse(value);
  const { domain, observedAt, state: currentState, ...technical } = input;
  const title = titles[domain];
  const reasons: string[] = [];
  if (domain === "authentication-access") {
    if (input.repositoryMatch !== "match") reasons.push(`Repository alignment: ${input.repositoryMatch}`);
    if (input.authorization !== "authorized") reasons.push(`Repository authorization: ${input.authorization}`);
  } else if (domain === "artifact-library") {
    if (input.snapshotIntegrity === "inspection_limited") reasons.push("Catalogue metadata checked. Full snapshot inspection exceeded the automatic inspection limit.");
    if (input.cacheRefresh === "deferred") reasons.push("Automatic catalogue refresh deferred at its work limit.");
    if (input.cacheRefresh === "in_progress") reasons.push(`Last observed catalogue was ${input.catalogue}. Another request was refreshing it at the time of observation.`);
    if (input.cacheRefresh === "failed") reasons.push("Automatic catalogue refresh failed.");
    if (input.catalogue !== "fresh" && input.cacheRefresh !== "in_progress") reasons.push(`Catalogue: ${input.catalogue}`);
    if (input.validation !== "valid" && input.validation !== "not_run") reasons.push(`Artifact validation: ${input.validation}`);
  } else if (domain === "application-control-plane" && input.freshness !== "current") reasons.push(`Infrastructure freshness: ${input.freshness}`);
  else if (domain === "adt-runtime") {
    if (input.infrastructureReadiness === "unavailable") reasons.push("Runtime infrastructure readiness is unavailable.");
    if (input.executionPath === "authorization_required") reasons.push("Current repository authorization is required to verify the execution path.");
    if (input.managementReadiness === "unavailable") reasons.push("Runtime management is unavailable.");
    if (input.workflowStorageReadiness === "unavailable") reasons.push("Workflow storage is unavailable.");
    if (input.workflowStorageReadiness === "not_verified") reasons.push("Workflow storage has not been verified.");
    if (input.managementDiagnostic?.dependencies.broker.status === "unavailable") reasons.push("GitHub credential broker is unavailable.");
  }
  else if (domain === "codex-runner") {
    if (input.runnerRelease === "update_available") reasons.push("Runner update required.");
    if (input.emergencyStop === true) reasons.push("Emergency stop is active.");
    if (input.emergencyStop === "unknown") reasons.push("Emergency stop is not verified.");
    if (input.executorHealthy === false) reasons.push("Runner executor is unhealthy.");
  }
  const summary = [`${title} diagnostics`, `Observed: ${observedAt}`, `Status: ${currentState}`, ...reasons.map(reason => `- ${reason}`)].join("\n");
  return { summary, technical: JSON.stringify({ schema: "adt.safe-diagnostics.v1", domain, observedAt, status: currentState, reasons, technical }, null, 2) };
}

// v1 remains available to existing consumers. The page uses v2 to retain each
// observation's own timestamp and to represent partial or historical evidence.
export const diagnosticSections = {
  "overall": "Core operational health",
  ...titles,
  "knowledge-index": "Knowledge retrieval",
  "object-storage": "Object storage",
  "maintenance": "Maintenance",
} as const;
export type DiagnosticSectionId = keyof typeof diagnosticSections;

const observationTimestampLengthLimit = 32;
const time = z.iso.datetime().max(observationTimestampLengthLimit);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const configuration = z.enum(["configured", "missing", "invalid"]);
const reference = z.union([z.uuid(), z.string().regex(/^[A-Za-z0-9_-]{32}$/)]);
const fileFailure = z.enum(Object.keys(fileFailureCodes));
const cause = z.union([fileFailure,executionFailureCauseSchema, z.enum(runnerFailureCauses), z.enum(jobFailureReasons),
  z.enum(["configuration_missing", "runner_unavailable", "access_denied", "runner_unauthorized", "runner_update_required",
    "invalid_response", "fetch_error", "dns_failure", "connection_refused", "tls_failure", "network_connection_lost", "aborted",
    "request_timeout", "request_transport_failed", "request_aborted", "storage_operation_result_unknown", "runner_busy",
    "backup_not_found", "invalid_backup", "app_server_shutdown_unconfirmed", "restore_failed_rolled_back", "restore_rollback_failed",
    "sqlite_home_not_configured"]),
]);
const classification = z.strictObject({
  cause: cause.optional(),
  secondaryCause: cause.optional(),
  requestId: reference.optional(),
  httpStatus: z.int().min(100).max(599).optional(),
  outcome: z.enum(["not_started", "failed", "unconfirmed", "completed", "cancelled"]).optional(),
});

export function diagnosticFailure(input: {
  cause?: unknown; secondaryCause?: unknown; requestId?: unknown; httpStatus?: unknown; outcome?: unknown;
}) {
  const result = {
    cause: cause.safeParse(input.cause).data,
    secondaryCause: cause.safeParse(input.secondaryCause).data,
    requestId: reference.safeParse(input.requestId).data,
    httpStatus: classification.shape.httpStatus.safeParse(input.httpStatus).data,
    outcome: classification.shape.outcome.safeParse(input.outcome).data,
  };
  return Object.values(result).some(value => value !== undefined) ? result : undefined;
}

const freshness = z.enum(["current", "superseded", "unknown"]);
const component = z.strictObject({
  state: freshness,
  deployedRevision: sha,
  deployedReleaseRevision: count.optional(),
  expectedReleaseRevision: count.optional(),
  unknownReason: z.enum(infrastructureFreshnessUnknownReasons).optional(),
});
const componentKey = z.enum(["worker", "runtime", "runner"]);
const domainKey = z.enum(["authentication-access", "artifact-library", "application-control-plane", "adt-runtime", "codex-runner"]);
const validationCode = z.enum(["invalid_path", "unsupported_encoding", "blob_too_large", "missing_blob_sha",
  "blob_unavailable", "invalid_front_matter", "invalid_metadata", "invalid_body", "duplicate_id"]);
const validationDetails = z.strictObject({
  state: z.enum(["valid", "invalid", "unavailable"]),
  revision: sha, validCount: count.optional(), invalidCount: count.optional(),
  codes: z.array(validationCode).max(20),
  omittedErrorCount: count,
  failure: executionFailureEvidenceSchema.optional(),
});
export function diagnosticValidationCodes(errors: readonly { code: string }[] = [], omitted = 0) {
  const codes = errors.flatMap(({ code }) => {
    const parsed = validationCode.safeParse(code);
    return parsed.success ? [parsed.data] : [];
  }).slice(0, 20);
  return { codes, omittedErrorCount: omitted + errors.length - codes.length };
}

const jobId = z.string().regex(/^[a-f0-9]{48}$/);
const runnerControl = z.strictObject({
  emergencyStopped: z.boolean(), updatedAt: time, role: z.enum(["integrated", "controller"]),
  executorHealthy: z.boolean().optional(), hardRestartAttempted: z.boolean(), hardRestartSucceeded: z.boolean(),
  hardRestartReason: z.enum(["not_configured", "request_failed"]).optional(),
  restartFailure: classification.optional(), executorFailure: classification.optional(),
});
const authFields = runnerAuthEnvironmentReceipt.shape;
const runnerAuthEnvironment = z.strictObject({
  runnerReachable: authFields.runnerReachable, codexAppServerReady: authFields.codexAppServerReady,
  codexVersion: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/).optional(),
  codexVersionMatchesExpected: authFields.codexVersionMatchesExpected, codexNativeLibc: authFields.codexNativeLibc,
  codexAddressPolicyApplies: authFields.codexAddressPolicyApplies,
  customCaSource: authFields.customCaSource, customCaFileReadable: authFields.customCaFileReadable,
  systemCaBundlePresent: authFields.systemCaBundlePresent, systemCaBundleReadable: authFields.systemCaBundleReadable,
  systemCaBundleNonEmpty: authFields.systemCaBundleNonEmpty,
  httpProxyConfigured: authFields.httpProxyConfigured, httpsProxyConfigured: authFields.httpsProxyConfigured,
  allProxyConfigured: authFields.allProxyConfigured, noProxyConfigured: authFields.noProxyConfigured,
  dnsResolution: authFields.dnsResolution, ipv4Available: authFields.ipv4Available, ipv6Available: authFields.ipv6Available,
  systemResolverFirstFamily: authFields.systemResolverFirstFamily, runnerAddressPolicy: authFields.runnerAddressPolicy,
  runnerAddressPolicyEffective: authFields.runnerAddressPolicyEffective, kernelIpv6Disabled: authFields.kernelIpv6Disabled,
  ipv4TcpConnectivity: authFields.ipv4TcpConnectivity, ipv6TcpConnectivity: authFields.ipv6TcpConnectivity,
  ipv4TlsConnectivity: authFields.ipv4TlsConnectivity, ipv6TlsConnectivity: authFields.ipv6TlsConnectivity,
  ipv4TcpFailureReason: authFields.ipv4TcpFailureReason, ipv6TcpFailureReason: authFields.ipv6TcpFailureReason,
  ipv4TlsFailureReason: authFields.ipv4TlsFailureReason, ipv6TlsFailureReason: authFields.ipv6TlsFailureReason,
  deviceAuthRoute: authFields.deviceAuthRoute, codexHomeReadable: authFields.codexHomeReadable,
  codexHomeWritable: authFields.codexHomeWritable, storage: authFields.storage,
  appServerStartup: authFields.appServerStartup.unwrap().pick({ category: true, elapsedMs: true, exitCode: true, signal: true }).optional(),
});
const fileState = z.union([z.enum(["bucket_accessible", "operational"]), fileFailure]);
const fileMetrics = z.strictObject({
  files: count, bytes: z.string().regex(/^\d{1,24}$/), pending: count, unconfirmed: count, failed: count,
  extractionFailures: count, integrityFailures: count, cleanupPending: count.optional(), cleanupFailures: count.optional(),
});

export const storageDiagnosticReceipts = {
  readiness: z.object({
    state: fileState, metrics: fileMetrics,
    settings: z.object({ bucket: z.string().max(512), region: z.string().max(128), pathStyle: z.boolean(), maxFileBytes: count }).optional(),
  }),
  validation: z.object({ state: fileState, stage: z.enum(["write", "inspect", "read", "delete"]).optional() }),
  reconciliation: z.object({
    recovered: count, failed: count, deleted: count, deferred: count.optional(), cleaned: count.optional(), cleanupFailed: count.optional(),
  }),
};

export const DIAGNOSTIC_COLLECTION_LIMIT = 15;

const evidenceSchemas = {
  overall: z.strictObject({
    domains: z.array(z.strictObject({ domain: domainKey, status: state })).max(5),
    contributors: z.array(z.strictObject({ domain: domainKey, check: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/) })).max(8),
    omittedCount: count,
  }),
  authentication: inputSchema.options[0].omit({ domain: true, observedAt: true, state: true }).extend({
    appConfiguration: configuration, sessionConfiguration: configuration, failure: executionFailureEvidenceSchema.optional(),
    authorizationCheckedAt: time.optional(), permissionsCheckedAt: time.optional(),
    repositoryIdVerified: z.boolean().optional(), installationIdVerified: z.boolean().optional(),
  }),
  catalogue: inputSchema.options[1].omit({
    domain: true, observedAt: true, state: true, repository: true, branch: true, validation: true,
    validCount: true, invalidCount: true, validationCodes: true, omittedErrorCount: true,
  }).extend({
    backend: z.enum(["github", "file", "invalid"]),
    cacheBinding: configuration,
    cacheDiagnostic: executionFailureEvidenceSchema.optional(),
    refreshDiagnostic: executionFailureEvidenceSchema.optional(),
  }),
  catalogueAction: z.strictObject({
    action: z.enum(["refresh", "rebuild"]), revision: sha, refreshedAt: time,
    outcome: z.enum(["fresh", "refreshed", "stale", "degraded"]),
    failure: executionFailureEvidenceSchema.optional(),
  }),
  validation: validationDetails,
  deployment: inputSchema.options[2].pick({ deployedRevision: true, pullRequest: true, deployedAt: true }),
  freshness: z.strictObject({
    state: freshness, components: z.strictObject({ worker: component, runtime: component, runner: component }),
  }),
  runtime: inputSchema.options[3].omit({
    domain: true, observedAt: true, state: true, executionPath: true, managementDiagnostic: true,
    managementObservedAt: true, managementReadiness: true, workflowStorageReadiness: true,
    protocolCompatible: true, openaiAgents: true, langgraphGraph: true, adrianSecurity: true,
    adrianSecurityTest: true, wrappingKeyCompatible: true,
  }).extend({
    protocolCompatible: z.boolean().optional(), openaiAgents: z.boolean().optional(), langgraphGraph: z.boolean().optional(),
    adrianSecurity: z.boolean().optional(), adrianSecurityTest: z.boolean().optional(), wrappingKeyCompatible: z.boolean().optional(),
    failure: executionFailureEvidenceSchema.optional(), reference: reference.optional(),
  }),
  executionPath: z.strictObject({
    state: z.enum(["observed", "authorization_required", "unavailable"]),
    managementReadiness: readiness, workflowStorageReadiness: readiness,
    diagnostic: runtimeManagementDiagnosticSchema.optional(),
  }),
  runner: inputSchema.options[4].omit({
    domain: true, observedAt: true, state: true, controlObservedAt: true, emergencyStop: true, executorHealthy: true,
  }).extend({
    protocolVersion: count.optional(), releaseRevision: count.optional(), expectedReleaseRevision: count.optional(),
    cliVersion: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/).optional(),
    environments: z.strictObject({ configured: count, enabled: count, ready: count, managed: count }).optional(),
    capabilityFailure: classification.optional(), authFailure: classification.optional(), environmentFailure: classification.optional(),
  }),
  control: runnerControl,
  jobs: z.strictObject({
    active: z.boolean(), activeJobId: jobId.optional(), workflowAttemptMatched: z.boolean().optional(), omittedCount: count,
    jobs: z.array(z.strictObject({
      state: z.enum(["queued", "running", "cancelling", "completed", "failed", "cancelled"]),
      createdAt: time, updatedAt: time, jobId: jobId.optional(), failure: classification.optional(),
    })).max(DIAGNOSTIC_COLLECTION_LIMIT),
  }),
  workspaces: z.strictObject({
    omittedCount: count,
    workspaces: z.array(z.strictObject({
      enabled: z.boolean(), ready: z.boolean(), managed: z.boolean(), repositoryIdentityAvailable: z.boolean(),
      filesystemReady: z.boolean().optional(), gitAvailable: z.boolean().optional(), rootCheckout: z.boolean().optional(),
      rootHead: sha, rootDirty: z.boolean().nullable().optional(),
      sandbox: z.enum(["available", "unavailable", "unknown", "unsupported"]),
      sandboxBackend: z.enum(["bubblewrap", "container", "unknown"]).optional(),
      sandboxReason: z.enum(["ok", "read_only_not_supported", "execution_probe_failed", "sandbox_helper_unavailable",
        "user_namespace_unavailable", "uid_mapping_denied", "pid_namespace_unavailable", "network_namespace_unavailable",
        "loopback_configuration_denied", "proc_unavailable", "permission_denied", "sandbox_initialization_failed", "timeout", "unknown"]).optional(),
      readinessFailure: classification.optional(), workspaceFailure: classification.optional(),
    })).max(DIAGNOSTIC_COLLECTION_LIMIT),
  }),
  runnerStorage: runnerSqliteStorageSchema.shape.status.omit({ latestBackupId: true, lastBackupFailure: true }).extend({
    backupCount: count, lastBackupFailure: classification.optional(),
  }),
  runnerRecovery: z.strictObject({ action: z.enum(["backup", "restore"]), confirmed: z.boolean() }),
  codexTest: z.union([codexTestResultSchema.options[0],
    codexTestResultSchema.options[1].omit({ evidence: true }).extend({ failure: classification.optional() })]),
  authEnvironment: runnerAuthEnvironment,
  knowledge: knowledgeIndexStatusSchema.pick({ lexical: true, semantic: true }).strict().extend({
    revision: sha, indexedRevision: sha, documents: count, chunks: count, embedded: count, failed: count, indexing: count,
    retryAt: time.nullable(), canMaintain: z.boolean().optional(),
    failure: knowledgeFailureSchema.optional(), lastIndexFailure: knowledgeFailureSchema.optional(),
    configuration: z.strictObject({ dimensions: count, batchSize: count }).nullable(),
  }),
  knowledgeMaintenance: z.strictObject({ action: z.enum(["refresh", "rebuild"]), semantic: knowledgeIndexStatusSchema.shape.semantic }),
  storageReadiness: z.strictObject({
    state: fileState, metrics: fileMetrics, pathStyle: z.boolean().optional(), maxFileBytes: count.optional(),
  }),
  storageValidation: storageDiagnosticReceipts.validation.strict(),
  storageReconciliation: storageDiagnosticReceipts.reconciliation.strict(),
  maintenance: z.strictObject({ freshness, targets: z.array(componentKey).max(3) }),
};

const sectionEvidence = {
  overall: { overall: "pending" },
  "authentication-access": { authentication: "pending" },
  "artifact-library": { catalogue: "pending", catalogueAction: "not_queried", validation: "not_queried" },
  "application-control-plane": { deployment: "pending", freshness: "pending" },
  "adt-runtime": { runtime: "pending", executionPath: "pending" },
  "codex-runner": {
    runner: "pending", control: "pending", jobs: "not_queried", workspaces: "not_queried",
    runnerStorage: "not_queried", runnerRecovery: "not_queried", codexTest: "not_queried", authEnvironment: "not_queried",
  },
  "knowledge-index": { knowledge: "pending", knowledgeMaintenance: "not_queried" },
  "object-storage": { storageReadiness: "not_queried", storageValidation: "not_queried", storageReconciliation: "not_queried" },
  maintenance: { maintenance: "pending" },
} as const;

export type DiagnosticEvidenceKey = keyof typeof evidenceSchemas;
const observationState = z.enum(["not_queried", "pending", "observed", "stale", "unavailable"]);
const observationMetadata = z.strictObject({
  state: observationState,
  observedAt: time.optional(),
  attemptedAt: time.optional(),
  failure: classification.optional(),
});
export type DiagnosticEvidence = z.input<typeof observationMetadata> & { details?: unknown };
export function diagnosticEvidence(
  details: unknown,
  observedAt?: string,
  options: { pending?: boolean; attemptedAt?: string; failure?: DiagnosticEvidence["failure"] } = {},
): DiagnosticEvidence {
  const { pending, attemptedAt, failure } = options;
  return {
    state: pending ? "pending" : details !== undefined ? attemptedAt ? "stale" : "observed"
      : attemptedAt ? "unavailable" : "not_queried",
    observedAt, attemptedAt, failure, details,
  };
}

type ValidatedEvidence = Omit<DiagnosticEvidence, "details"> & { details?: unknown; omitted?: "invalid_evidence" | "size_limit" };
type NamedEvidence = ValidatedEvidence & { name: DiagnosticEvidenceKey };

export function validateDiagnosticEvidence(key: DiagnosticEvidenceKey, value: DiagnosticEvidence): ValidatedEvidence {
  const { details, ...metadata } = value;
  const observation = observationMetadata.safeParse(metadata);
  const result = details === undefined ? undefined : evidenceSchemas[key].safeParse(details);
  if (!observation.success || result && (!result.success || !observation.data.observedAt) ||
      !result && (value.state === "observed" || value.state === "stale")) {
    return { state: "unavailable", observedAt: time.safeParse(value.observedAt).data, omitted: "invalid_evidence" };
  }
  return { ...observation.data, details: result?.data };
}

function diagnosticsPageSections(
  statuses: ReadonlyMap<DiagnosticSectionId, unknown>,
  observations: ReadonlyMap<DiagnosticEvidenceKey, DiagnosticEvidence>,
  only?: DiagnosticSectionId,
) {
  function readEvidence(key: DiagnosticEvidenceKey, initialState: DiagnosticEvidence["state"]) {
    const observation = observations.get(key);
    return observation ? validateDiagnosticEvidence(key, observation) : { state: initialState };
  }
  const ids = only ? [only] : Object.keys(diagnosticSections) as DiagnosticSectionId[];
  return ids.map(domain => {
    const evidence: NamedEvidence[] = Object.entries(sectionEvidence[domain]).map(([name, initialState]) => ({
      name: name as DiagnosticEvidenceKey,
      ...readEvidence(name as DiagnosticEvidenceKey, initialState),
    }));
    return {
      domain,
      status: state.or(z.literal("stale")).safeParse(statuses.get(domain)).data ?? (domain === "object-storage" ? "unknown" : "pending"),
      evidence,
    };
  });
}

const reportByteLimit = 48 * 1024;

function collectionTrims<Row>(
  evidence: NamedEvidence,
  details: { omittedCount: number },
  field: "jobs" | "workspaces",
  rows: readonly Row[],
  priority: (row: Row) => number,
) {
  const retained = [...rows];
  return [...rows].reverse().map(row => ({
    priority: priority(row),
    remove() {
      retained.splice(retained.lastIndexOf(row), 1);
      evidence.details = {
        ...details,
        [field]: retained,
        omittedCount: Math.min(Number.MAX_SAFE_INTEGER, details.omittedCount + (rows.length - retained.length)),
      };
      evidence.omitted = "size_limit";
    },
  }));
}

export function buildDiagnosticsPageReport(
  statuses: ReadonlyMap<DiagnosticSectionId, unknown>,
  observations: ReadonlyMap<DiagnosticEvidenceKey, DiagnosticEvidence>,
  only?: DiagnosticSectionId,
) {
  const sections = diagnosticsPageSections(statuses, observations, only);
  const encoder = new TextEncoder();
  function withinLimit() {
    const report = JSON.stringify({ schema: "adt.safe-diagnostics.v2", sections }, null, 2);
    return encoder.encode(report).byteLength <= reportByteLimit ? report : undefined;
  }
  const full = withinLimit();
  if (full !== undefined) return full;

  const evidence = sections.flatMap(section => section.evidence);
  const storage = evidence.find(item => item.name === "runnerStorage");
  const storageDetails = evidenceSchemas.runnerStorage.safeParse(storage?.details).data;
  // The storage receipt accepts legacy date strings. A long date can consume the budget on its own.
  if (storage && storageDetails?.lastSuccessfulBackupAt && storageDetails.lastSuccessfulBackupAt.length > observationTimestampLengthLimit) {
    storage.details = { ...storageDetails, lastSuccessfulBackupAt: undefined };
    storage.omitted = "size_limit";
    const report = withinLimit();
    if (report !== undefined) return report;
  }

  const workspace = evidence.find(item => item.name === "workspaces");
  const workspaceDetails = evidenceSchemas.workspaces.safeParse(workspace?.details).data;
  const jobs = evidence.find(item => item.name === "jobs");
  const jobDetails = evidenceSchemas.jobs.safeParse(jobs?.details).data;
  // Remove routine rows before failures or active work, retaining the original display order.
  const trims = [
    ...(workspace && workspaceDetails ? collectionTrims(workspace, workspaceDetails, "workspaces", workspaceDetails.workspaces,
      row => row.readinessFailure || row.workspaceFailure || (row.enabled && !row.ready) ? 1 : 0) : []),
    ...(jobs && jobDetails ? collectionTrims(jobs, jobDetails, "jobs", jobDetails.jobs, row => {
      if (row.jobId && row.jobId === jobDetails.activeJobId) return 2;
      return row.failure || row.state === "failed" ? 1 : 0;
    }) : []),
  ].sort((a, b) => a.priority - b.priority);
  for (const trim of trims) {
    trim.remove();
    const report = withinLimit();
    if (report !== undefined) return report;
  }

  // Each envelope is bounded by the fixed roster of evidence and the metadata schema.
  // Keep envelopes and discard the least essential detail objects first if more space is needed.
  const essential = new Set<DiagnosticEvidenceKey>(["overall", "authentication", "catalogue", "freshness", "runtime",
    "executionPath", "runner", "control", "knowledge", "storageReadiness", "maintenance"]);
  const candidates = evidence.filter(item => item.details !== undefined);
  candidates.sort((a, b) => Number(essential.has(a.name)) - Number(essential.has(b.name)));
  for (const item of candidates) {
    delete item.details;
    item.omitted = "size_limit";
    const report = withinLimit();
    if (report !== undefined) return report;
  }
  throw new RangeError("Diagnostic report metadata exceeds the size limit.");
}

export function buildDiagnosticsSectionSummary(
  statuses: ReadonlyMap<DiagnosticSectionId, unknown>,
  observations: ReadonlyMap<DiagnosticEvidenceKey, DiagnosticEvidence>,
  section: DiagnosticSectionId,
) {
  const [report] = diagnosticsPageSections(statuses, observations, section);
  const lines = [`${diagnosticSections[section]} diagnostics`, `Status: ${report.status}`];
  for (const item of report.evidence) {
    const details = "details" in item ? item.details : undefined;
    const at = "observedAt" in item && item.observedAt ? ` (${item.observedAt})` : "";
    lines.push(`${item.name}: ${item.state}${at}`);
    if (item.name === "control" && evidenceSchemas.control.safeParse(details).data?.emergencyStopped) lines.push("Emergency stop was active when observed.");
    if (item.name === "catalogue") {
      const catalogue = evidenceSchemas.catalogue.safeParse(details).data;
      if (catalogue) lines.push(`Catalogue: ${catalogue.catalogue}${catalogue.cacheRefresh ? ` · ${catalogue.cacheRefresh}` : ""}`);
    }
    if (item.name === "validation") {
      const validation = evidenceSchemas.validation.safeParse(details).data;
      if (validation) lines.push(`Artifact validation: ${validation.state}`);
    }
  }
  return lines.join("\n");
}
