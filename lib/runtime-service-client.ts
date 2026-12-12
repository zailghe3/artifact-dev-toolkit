import { executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { z } from "zod";
import {
  managementDependenciesSchema, managementEvidenceSchema, managementFailureCauseSchema, runtimeControlErrorCodeSchema,
  repositoryBrokerCauseSchema, RepositoryBrokerError,
  RUNTIME_CONTROL_PATH, RUNTIME_CONTROL_BYTES, RUNTIME_MANAGEMENT_DIAGNOSTIC_SCHEMA,
  RUNTIME_MANAGEMENT_DIAGNOSTIC_TIMEOUT_MS, RUNTIME_REPOSITORY_BROKER_PATH,
  type ManagementDependencies, type ManagementFailureCause, type ManagementObservation, type RepositoryBrokerRequest,
  type RuntimeControlCommand, type RuntimeManagementDiagnostic,
} from "../adt-runtime/src/runtime-control-contract.ts";
import { ADT_RUNTIME_PROTOCOL, signedHeaders, boundedJson, runtimeRequestId,
  runtimeServiceTarget, type ADTRuntimeConfiguration } from "./adt-runtime-client.ts";
import { ResponseJsonError } from "./bounded-json.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";

const encoder = new TextEncoder();
export const WORKFLOW_OVERVIEW_HISTORY_LIMIT = 10;
export const WORKFLOW_HISTORY_LIMIT = 50;

function post(target: URL, headers: Record<string, string>, body: string, signal: AbortSignal) {
  return fetch(target, { method: "POST", headers, body, redirect: "manual", signal });
}

function targetFailure(base: string | undefined, secret: string | undefined): ManagementFailureCause {
  if (!base?.trim()) return "runtime_url_missing";
  if (!secret?.trim()) return "runtime_authentication_missing";
  if (secret.length < 32) return "runtime_authentication_invalid";
  return "runtime_url_invalid";
}

function transportCause(error: unknown, signal: AbortSignal): ManagementFailureCause {
  if (signal.aborted) return "request_timeout";
  const { reason } = classifyTransportException(error);
  switch (reason) {
    case "timeout": return "request_timeout";
    case "aborted": return "request_aborted";
    case "unknown":
    case "fetch_type_error": return "transport_unknown";
    default: return reason;
  }
}

function responseCause(error: unknown, signal: AbortSignal): ManagementFailureCause {
  if (signal.aborted) return "request_timeout";
  return error instanceof ResponseJsonError ? error.causeCode : "response_body_unreadable";
}

const wireSchema = z.object({
  protocolVersion: z.string().regex(/^adt-runtime-v\d{1,3}$/),
  ok: z.boolean(),
  result: z.unknown().optional(),
  code: z.unknown().optional(),
  error: z.object({ code: z.unknown() }).optional(),
  management: z.unknown().optional(),
  cause: z.unknown().optional(),
  execution: z.unknown().optional(),
});
const namedWorkflow = z.object({ name: z.string() });
const historySchema = z.array(z.object({
  id: z.string().min(1),
  workflowId: z.string().min(1),
  status: z.enum(["queued", "running", "waiting_approval", "cancelling", "succeeded", "failed", "cancelled", "rejected"]),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  currentStepId: z.string().optional(),
  workflowSnapshot: namedWorkflow.optional(),
  semanticWorkflowSnapshot: namedWorkflow.optional(),
}));

const runtimeServiceErrorCodes = {
  not_configured: "runtime_not_configured",
  unreachable: "runtime_transport_unavailable",
  malformed_response: "runtime_response_invalid",
  authentication_failed: "runtime_authentication_failed",
  protocol_incompatible: "protocol_incompatible",
  request_rejected: "runtime_request_rejected",
  management_unavailable: "runtime_unavailable",
  nonce_persistence_unavailable: "nonce_persistence_unavailable",
  storage_query_unavailable: "storage_query_unavailable",
  storage_data_invalid: "storage_data_invalid",
} as const;
type RuntimeServiceErrorCode = typeof runtimeServiceErrorCodes[keyof typeof runtimeServiceErrorCodes];
type RuntimeManagementErrorCode = RuntimeServiceErrorCode | z.infer<typeof runtimeControlErrorCodeSchema> | "body_too_large";
const serviceFailures = new Set<RuntimeManagementErrorCode>(Object.values(runtimeServiceErrorCodes));

export class RuntimeManagementError extends Error {
  readonly code: RuntimeManagementErrorCode;
  readonly observation: ManagementObservation;
  readonly operation?: RuntimeControlCommand["operation"];
  constructor(code: RuntimeManagementErrorCode, observation: ManagementObservation, operation?: RuntimeControlCommand["operation"]) {
    super(code);
    this.code = code;
    this.observation = observation;
    this.operation = operation;
  }
}

export function isRuntimeServiceFailure(error: unknown): error is RuntimeManagementError & { code: RuntimeServiceErrorCode } {
  return error instanceof RuntimeManagementError && serviceFailures.has(error.code);
}

async function requestRuntimeControl<T>(config: ADTRuntimeConfiguration, input: RuntimeControlCommand, timeoutMs?: number) {
  const started = Date.now();
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const requestId = await runtimeRequestId(nonce);
  const received: { httpStatus?: number; evidence?: z.infer<typeof managementEvidenceSchema> } = {};
  const observe = (stage: ManagementObservation["stage"], result: ManagementObservation["result"], cause?: ManagementFailureCause, execution?: ExecutionFailureEvidence): ManagementObservation => {
    const observation = {
      authenticated: null, protocolCompatible: null, noncePersisted: null, accepted: null, dispatched: null,
      ...received.evidence, requestId, stage, result, httpStatus: received.httpStatus, elapsedMs: Date.now() - started, cause, execution,
    };
    console.info(JSON.stringify({ event: "worker_runtime_management_request", operation: input.operation, ...observation }));
    return observation;
  };
  const fail = (stage: ManagementObservation["stage"], result: ManagementObservation["result"], code?: RuntimeManagementErrorCode, cause?: ManagementFailureCause, execution?: ExecutionFailureEvidence): never => {
    const fallback = runtimeServiceErrorCodes[result as keyof typeof runtimeServiceErrorCodes] ?? "runtime_unavailable";
    throw new RuntimeManagementError(code ?? fallback, observe(stage, result, cause, execution), input.operation);
  };

  const target = runtimeServiceTarget(config.baseUrl, config.authSecret, RUNTIME_CONTROL_PATH);
  if (!target) return fail("configuration", "not_configured", undefined, targetFailure(config.baseUrl, config.authSecret));
  const body = JSON.stringify(input);
  if (encoder.encode(body).byteLength > RUNTIME_CONTROL_BYTES) return fail("validation", "request_rejected", "body_too_large");
  let headers: Awaited<ReturnType<typeof signedHeaders>>;
  try { headers = await signedHeaders(config.authSecret!, "POST", RUNTIME_CONTROL_PATH, body, nonce); }
  catch { return fail("configuration", "not_configured", undefined, "request_signing_failed"); }
  const diagnostic = input.operation === "runs.diagnose";
  const signal = AbortSignal.timeout(timeoutMs ?? (input.operation === "provider" ? 120_000 : 30_000));
  let response: Response;
  try {
    response = await post(target, headers, body, signal);
  } catch (error) {
    return fail("transport", "unreachable", undefined, transportCause(error, signal));
  }
  received.httpStatus = response.status;
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    return fail("response", "request_rejected", undefined, "unexpected_redirect");
  }
  if (response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
    void response.body?.cancel().catch(() => undefined);
    return fail("response", "malformed_response", undefined, "unexpected_html");
  }
  let value: unknown;
  try { value = await boundedJson(response, diagnostic ? 8_192 : RUNTIME_CONTROL_BYTES); }
  catch (error) { return fail("response", "malformed_response", undefined, responseCause(error, signal)); }
  const parsed = wireSchema.safeParse(value);
  if (!parsed.success) return fail("response", "malformed_response", undefined, "response_schema_invalid");
  const wire = parsed.data;
  if (wire.protocolVersion !== ADT_RUNTIME_PROTOCOL) return fail("protocol", "protocol_incompatible");
  let evidence: z.infer<typeof managementEvidenceSchema> | undefined;
  if (wire.management !== undefined) {
    const checked = managementEvidenceSchema.safeParse(wire.management);
    if (!checked.success) return fail("response", "malformed_response", undefined, "response_evidence_invalid");
    if (checked.data.requestId !== requestId) return fail("response", "malformed_response", undefined, "response_correlation_mismatch");
    evidence = received.evidence = checked.data;
  }
  if (response.ok && wire.ok === true && wire.result !== undefined) {
    if (wire.code !== undefined || wire.error !== undefined || evidence && evidence.result !== "ok")
      return fail("response", "malformed_response", undefined, "response_fields_inconsistent");
    if (diagnostic) {
      const dependencies = managementDependenciesSchema.safeParse(wire.result);
      if (!dependencies.success || evidence?.result !== "ok" || !evidence.authenticated ||
        !evidence.protocolCompatible || !evidence.noncePersisted || !evidence.accepted || !evidence.dispatched)
        return fail("response", "malformed_response", undefined, "response_evidence_invalid");
      return { result: dependencies.data as T, observation: observe("complete", "ok") };
    }
    if (input.operation === "runs.list" && !historySchema.max(input.limit).safeParse(wire.result).success)
      return fail("response", "malformed_response", undefined, "workflow_history_invalid");
    return { result: wire.result as T, observation: observe("complete", "ok") };
  }
  if (response.ok || wire.ok !== false || wire.result !== undefined)
    return fail("response", "malformed_response", undefined, "response_fields_inconsistent");
  const code = runtimeControlErrorCodeSchema.safeParse(wire.code ?? wire.error?.code).data;
  if (!code) return fail("response", "malformed_response", undefined, "response_schema_invalid");
  const cause = evidence ? managementFailureCauseSchema.safeParse(wire.cause).data : undefined;
  if (code === "invalid_request" && input.operation === "runs.launch" && input.browserOllamaVersion)
    return fail("validation", "request_rejected", "ollama_browser_runtime_unavailable", cause ?? "request_invalid");
  if (code === "invalid_request" && input.operation === "runs.launch" && input.codexIntegrationVersion)
    return fail("validation", "request_rejected", "codex_integration_unavailable", cause ?? "request_invalid");
  if (code === "invalid_request" && input.operation === "runs.launch" && input.skillVersion)
    return fail("validation", "request_rejected", "skill_runtime_unavailable", cause ?? "request_invalid");
  if (code === "invalid_request" && input.operation === "runs.launch" && input.conditionVersion) {
    return fail("validation", "request_rejected", "workflow_condition_runtime_unavailable", cause ?? "request_invalid");
  }
  if (code === "invalid_request" && (input.operation === "proposals" || input.operation.startsWith("knowledge.") &&
      input.operation !== "knowledge.from-action" || input.operation === "runs.launch" && (input.advisorVersion || input.implementation || input.verification))) {
    return fail("validation", "request_rejected", "advisor_runtime_unavailable", cause ?? "request_invalid");
  }
  if (code === "invalid_request" && (["runs.interaction", "runs.activity", "runs.content", "runs.display", "runs.outputs"].includes(input.operation) ||
      input.operation === "runs.launch" && input.interactionVersion)) {
    return fail("validation", "request_rejected", "workflow_interaction_runtime_unavailable", cause ?? "request_invalid");
  }
  if (code === "invalid_request" && (input.operation.startsWith("conversations.") || input.operation.startsWith("writing.") ||
      input.operation === "notifications" || input.operation === "runs.stream" || input.operation === "runs.action" ||
      input.operation === "knowledge.from-action" || input.operation === "runs.launch" && (input.conversation || input.initiatorId))) {
    return fail("validation", "request_rejected", "conversation_runtime_unavailable", cause ?? "request_invalid");
  }
  if (evidence) {
    if (evidence.result === "ok") return fail("response", "malformed_response", undefined, "response_fields_inconsistent");
    return fail(evidence.stage, evidence.result, code === "runtime_unavailable" ? undefined : code, cause,
      executionFailureEvidenceSchema.safeParse(wire.execution).data);
  }
  // Release 16 and earlier can return either error envelope. The HTTP status
  // and allowlisted code are observable. Nonce persistence and dispatch are unknown.
  if (input.operation === "runs.list" && code === "invalid_run_snapshot") return fail("storage", "storage_data_invalid");
  switch (code) {
    case "runtime_authentication_failed": return fail("authentication", "authentication_failed");
    case "protocol_incompatible": return fail("protocol", "protocol_incompatible");
    case "invalid_request": return fail("validation", "request_rejected", code, "request_invalid");
    case "runtime_unavailable": return fail("management", "management_unavailable");
    default: return fail("dispatch", "operation_rejected", code);
  }
}

export async function runtimeControl<T>(config: ADTRuntimeConfiguration, input: RuntimeControlCommand): Promise<T> {
  return (await requestRuntimeControl<T>(config, input)).result;
}

export async function diagnoseRuntimeManagement(
  config: ADTRuntimeConfiguration,
  scope: Extract<RuntimeControlCommand, { operation: "runs.diagnose" }>["scope"],
): Promise<RuntimeManagementDiagnostic> {
  const { repositoryId } = scope;
  const unknown = { status: "not_verified" as const };
  const command = { operation: "runs.diagnose", repositoryId, scope } as const;
  const dependencies = requestRuntimeControl<ManagementDependencies>(config, { ...command, includeFailureCauses: true },
    RUNTIME_MANAGEMENT_DIAGNOSTIC_TIMEOUT_MS).catch((error: unknown) => {
    if (!(error instanceof RuntimeManagementError) || error.code !== "invalid_request" || error.observation.httpStatus !== 400) throw error;
    return requestRuntimeControl<ManagementDependencies>(config, command, RUNTIME_MANAGEMENT_DIAGNOSTIC_TIMEOUT_MS);
  });
  const [probe, workflowHistory] = await Promise.all([
    dependencies.catch(error => {
      if (!(error instanceof RuntimeManagementError)) throw error;
      return { observation: error.observation, result: { postgres: unknown, checkpoints: unknown, workflow: unknown, broker: unknown } };
    }),
    // Use the same limit and response validation as the full Workflow history page.
    // Only the observation survives this read. No run data enters the report.
    requestRuntimeControl(config, { operation: "runs.list", repositoryId, limit: WORKFLOW_HISTORY_LIMIT },
      RUNTIME_MANAGEMENT_DIAGNOSTIC_TIMEOUT_MS).then(({ observation }) => observation, error => {
      if (!(error instanceof RuntimeManagementError)) throw error;
      return error.observation;
    }),
  ]);
  const { result, elapsedMs, dispatched } = workflowHistory;
  const storageFailure = result === "storage_query_unavailable" || result === "storage_data_invalid" ? result : undefined;
  const status = result === "ok" ? "available"
    : storageFailure || dispatched || probe.observation.result === "ok" ? "unavailable" : "not_verified";
  return {
    schema: RUNTIME_MANAGEMENT_DIAGNOSTIC_SCHEMA,
    management: probe.observation,
    workflowHistory,
    dependencies: { ...probe.result, workflow: { status, elapsedMs, ...(storageFailure ? { result: storageFailure } : {}),
      ...(workflowHistory.cause ? {cause:workflowHistory.cause} : {}) } },
  };
}

const credentialSchema = z.object({
  token: z.string().min(1).max(4_096), expiresAt: z.string(),
  permissions: z.object({ contents: z.enum(["read", "write"]).optional(), pull_requests: z.enum(["read", "write"]).optional() }).passthrough(),
});
export async function requestRepositoryCredential(config: { base?: string; authSecret?: string }, input: RepositoryBrokerRequest, timeoutMs = 30_000) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const requestId = await runtimeRequestId(nonce);
  const fail = (cause: ManagementFailureCause, code: RepositoryBrokerError["code"] = "github_broker_unavailable", httpStatus?: number): never => {
    console.info(JSON.stringify({ event: "runtime_repository_broker_failed", requestId, httpStatus, code, cause }));
    throw new RepositoryBrokerError(code, cause, requestId, httpStatus);
  };
  const target = runtimeServiceTarget(config.base, config.authSecret, RUNTIME_REPOSITORY_BROKER_PATH);
  if (!target) return fail(targetFailure(config.base, config.authSecret), "runtime_not_configured");
  const body = JSON.stringify(input);
  if (encoder.encode(body).byteLength > 8192) return fail("broker_request_invalid");
  let headers: Awaited<ReturnType<typeof signedHeaders>>;
  try { headers = await signedHeaders(config.authSecret!, "POST", RUNTIME_REPOSITORY_BROKER_PATH, body, nonce); }
  catch { return fail("request_signing_failed"); }
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try { response = await post(target, headers, body, signal); }
  catch (error) { return fail(transportCause(error, signal)); }
  const rejected = (cause: ManagementFailureCause, code?: RepositoryBrokerError["code"]) => fail(cause, code, response.status);
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    return rejected("unexpected_redirect");
  }
  if (response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
    void response.body?.cancel().catch(() => undefined);
    return rejected("unexpected_html");
  }
  let value: unknown;
  try { value = await boundedJson(response, 8192); }
  catch (error) { return rejected(responseCause(error, signal)); }
  const parsed = wireSchema.safeParse(value);
  if (!parsed.success) return rejected("response_schema_invalid");
  const wire = parsed.data;
  if (wire.protocolVersion !== ADT_RUNTIME_PROTOCOL || wire.code === "protocol_incompatible")
    return rejected("protocol_incompatible", "protocol_incompatible");
  if (response.ok !== wire.ok || wire.ok && wire.code !== undefined || !wire.ok && wire.result !== undefined)
    return rejected("response_fields_inconsistent");
  if (!wire.ok) {
    const cause = repositoryBrokerCauseSchema.safeParse(wire.cause).data;
    if (wire.code === "permission_denied")
      return rejected(cause ?? (response.status === 401 ? "broker_authentication_rejected" : "broker_authority_denied"), "permission_denied");
    if (wire.code === "invalid_request") return rejected(cause ?? "broker_request_invalid");
    if (wire.code === "github_broker_unavailable") return rejected(cause ?? "broker_dispatch_failed");
    return rejected("response_schema_invalid");
  }
  const result = credentialSchema.safeParse(wire.result);
  return result.success ? result.data : rejected("response_schema_invalid");
}
