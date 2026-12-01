import { readRunnerFailureEvidence, type RunnerFailureEvidence } from "../codex-runner/src/runner-failure-contract.ts";
import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import { executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { managementObservationSchema, runtimeControlSchema } from "../adt-runtime/src/runtime-control-contract.ts";
import { failureCauseLabel } from "./failure-cause-label.ts";
import { safeGitHubUrl } from "./edit-ui.ts";
import type { ManagementObservation, RuntimeControlCommand } from "../adt-runtime/src/runtime-control-contract.ts";

type FailureSource = "transport" | "http" | "response";
type Outcome = "rejected" | "definitive_failure" | "unconfirmed" | "read_failed";
type Dispatch = "not_started" | "dispatched" | "unknown";
type ApiDiagnostic = ManagementObservation & {
  component: "adt_runtime" | "worker";
  operation?: RuntimeControlCommand["operation"];
};

const runtimeOperations = new Set(runtimeControlSchema.options.map(option => option.shape.operation.value));
const operationOutcomeHeader = "X-ADT-Operation-Outcome";

/** Use at the boundary that knows the disposition of this particular mutation. */
export function withApiMutationOutcome(response: Response, outcome: "rejected" | "definitive_failure") {
  const headers = new Headers(response.headers);
  headers.set(operationOutcomeHeader, outcome);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const safeCode = (value: unknown) =>
  typeof value === "string" && /^[a-z][a-z0-9_]{1,79}$/.test(value) ? value : undefined;
const safeReference = (value: unknown) =>
  typeof value === "string" && /^(?:[A-Za-z0-9_-]{32}|[a-f0-9-]{36})$/.test(value) ? value : undefined;
const safeMessage = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly source: FailureSource;
  readonly outcome: Outcome;
  readonly requestId?: string;
  readonly causeCode?: string;
  readonly fieldErrors?: Record<string, string[]>;
  readonly diagnostic?: ApiDiagnostic;
  readonly dispatch: Dispatch;
  readonly execution?: ExecutionFailureEvidence;
  readonly recoveryBranch?: string;
  runnerEvidence?: RunnerFailureEvidence;
  securityTest?: { stage: "transport" | "upgrade" | "login" | "policy" | "sdk" | "runtime"; httpStatus?: number };
  deviceAuthReason?: string;
  signInUrl?: string;
  runnerTransport?: string;

  constructor(status: number, code: string | undefined, message: string, source: FailureSource,
    outcome: Outcome, requestId?: string, causeCode?: string, fieldErrors?: Record<string, string[]>,
    diagnostic?: ApiDiagnostic, dispatch: Dispatch = "unknown", execution?: ExecutionFailureEvidence, recoveryBranch?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.source = source;
    this.outcome = outcome;
    this.requestId = requestId;
    this.causeCode = causeCode;
    this.fieldErrors = fieldErrors;
    this.diagnostic = diagnostic;
    this.dispatch = dispatch;
    this.execution = diagnostic?.execution ?? execution;
    this.recoveryBranch = recoveryBranch;
  }
}

type ApiFetcher = (input: string, init: RequestInit) => Promise<Response>;
const readOnly = (method?: string) => method === undefined || ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

export async function fetchApiResponse(input: string, init?: RequestInit, fetcher: ApiFetcher = fetch, mutation = !readOnly(init?.method)): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(input, { cache: "no-store", ...init });
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    const timeout = name === "TimeoutError" || init?.signal?.reason instanceof Error && init.signal.reason.name === "TimeoutError";
    const aborted = !timeout && (name === "AbortError" || init?.signal?.aborted);
    throw new ApiRequestError(0, timeout ? "request_timeout" : aborted ? "request_aborted" : "request_transport_failed",
      timeout ? "The request timed out." : aborted ? "The request was interrupted." : "The browser could not reach ADT.",
      "transport", mutation ? "unconfirmed" : "read_failed");
  }
  if (!response.ok) throw await readApiFailure(response, mutation);
  return response;
}

export async function readApiFailure(response: Response, mutation: boolean): Promise<ApiRequestError> {
  let value: Record<string, unknown> = {};
  let invalidResponse: ResponseJsonError["causeCode"] | "response_schema_invalid" | undefined;
  try {
    value = object(await readResponseJson(response, 32_768));
    if (!Object.keys(value).length) invalidResponse = "response_schema_invalid";
  }
  catch (error) { invalidResponse = error instanceof ResponseJsonError ? error.causeCode : "response_body_unreadable"; }

  const { status } = response;
  const code = safeCode(value.code) ?? safeCode(value.error);
  const observation = managementObservationSchema.safeParse(value.diagnostic).data;
  const operation = runtimeOperations.has(value.operation as RuntimeControlCommand["operation"])
    ? value.operation as RuntimeControlCommand["operation"] : undefined;
  const diagnostic: ApiDiagnostic | undefined = observation && observation.elapsedMs <= 3_600_000 ? {
    ...observation, component: observation.httpStatus === undefined ? "worker" : "adt_runtime", operation,
  } : undefined;
  const requestId = diagnostic?.requestId ?? safeReference(value.requestId);
  const serviceMessage = code === value.error ? undefined : safeMessage(value.error);
  const message = status === 401 && (!code || code === "authentication_required") ? "Your session could not be verified. Sign in again." :
    status === 403 ? serviceMessage ?? "You do not have permission for this operation." :
    serviceMessage ?? (code ? code.replaceAll("_", " ") + "." :
      invalidResponse ? "ADT returned an unreadable error response (HTTP " + status + ")." :
      "ADT could not complete the request (HTTP " + status + ").");
  const fieldErrors: Record<string, string[]> = {};
  for (const [field, messages] of Object.entries(object(value.fieldErrors)).slice(0, 20)) {
    if (!/^[a-z][a-z0-9.]{0,95}$/i.test(field) || !Array.isArray(messages) || Object.hasOwn(Object.prototype, field)) continue;
    const validated = messages.slice(0, 5).map(safeMessage).filter((entry): entry is string => entry !== undefined);
    if (validated.length) fieldErrors[field] = validated;
  }
  const explicitOutcome = response.redirected ? null : response.headers.get(operationOutcomeHeader);
  const execution = executionFailureEvidenceSchema.safeParse(value.executionDiagnostic).data;
  const executionEvidence = diagnostic?.execution ?? execution;
  const hasExecution = Boolean(executionEvidence && executionEvidence.outcome !== "not_started");
  const dispatched = diagnostic?.dispatched === true;
  const contradictory = response.redirected || response.type === "cors" || value.diagnostic !== undefined && !diagnostic ||
    value.executionDiagnostic !== undefined && !execution ||
    diagnostic?.dispatched === false && (diagnostic.accepted === true || hasExecution) ||
    dispatched && (diagnostic.accepted === false || diagnostic.authenticated === false || diagnostic.noncePersisted === false);
  const trustedPreAdmission = diagnostic?.dispatched === false && diagnostic.accepted === false &&
    !contradictory && diagnostic.result !== "ok" && diagnostic.stage !== "response";
  // Conversation preparation only reads the current timeline and submission identity.
  const readPreparation = diagnostic?.operation === "conversations.prepare" && !hasExecution;
  const rejected = mutation && !contradictory && (trustedPreAdmission ||
    explicitOutcome === "rejected" && (!dispatched && !hasExecution || readPreparation));
  const publicationFailure = diagnostic?.operation === "runs.publish" && diagnostic.authenticated === true &&
    diagnostic.dispatched === true && diagnostic.accepted === true && diagnostic.execution?.operation === "managed_publication" && diagnostic.execution.outcome === "failed";
  const failed = mutation && !trustedPreAdmission && !contradictory && (explicitOutcome === "definitive_failure" || publicationFailure);
  const dispatch = rejected ? "not_started" : dispatched || failed ? "dispatched" : "unknown";
  const error = new ApiRequestError(status, code ?? invalidResponse, message, "http",
    rejected ? "rejected" : failed ? "definitive_failure" : mutation ? "unconfirmed" : "read_failed",
    requestId, diagnostic?.cause, Object.keys(fieldErrors).length ? fieldErrors : undefined, diagnostic, dispatch, execution,
    safeGitHubUrl(value.branchUrl,"branch"));
  const runner = readRunnerFailureEvidence({...object(value.runnerEvidence),...Object.fromEntries(
    ["failureCause","incidentId","upstreamHttpStatus","jsonRpcCode","exitCode","origin"].filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]),
  )});
  if(Object.keys(runner).length)error.runnerEvidence=runner;
  const securityStages = ["transport", "upgrade", "login", "policy", "sdk", "runtime"] as const;
  const securityStage = securityStages.find(stage => stage === value.stage);
  if (securityStage) {
    const httpStatus = typeof value.httpStatus === "number" && Number.isInteger(value.httpStatus) &&
      value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : undefined;
    error.securityTest = { stage: securityStage, httpStatus };
  }
  if(value.runnerCode==="device_auth_start_failed"&&typeof value.deviceAuthReason==="string"&&
    ["chatgpt_login_disabled","device_auth_not_enabled","device_auth_upstream_forbidden","device_auth_rate_limited",
     "device_auth_upstream_unavailable","device_auth_upstream_rejected","device_auth_transport_error","device_auth_ca_configuration",
     "device_auth_http_client_configuration"].includes(value.deviceAuthReason))error.deviceAuthReason=value.deviceAuthReason;
  if(typeof value.runnerTransport==="string"&&["timeout","fetch_error","dns_failure","connection_refused","tls_failure","network_connection_lost","aborted"]
    .includes(value.runnerTransport))error.runnerTransport=value.runnerTransport;
  if(status===401&&typeof value.signInUrl==="string"&&value.signInUrl.length<=2048&&typeof location!=="undefined"){
    try{
      const signIn=new URL(value.signInUrl,location.origin);
      if(signIn.origin===location.origin&&signIn.pathname==="/sign-in"&&!signIn.username&&!signIn.password)error.signInUrl=signIn.pathname+signIn.search;
    }catch{/* An invalid redirect target is omitted. */}
  }
  return error;
}

export function invalidApiResponse(status?: number, mutation = false) {
  return new ApiRequestError(status ?? 0, "response_schema_invalid", "ADT returned a response in an unexpected format.",
    "response", mutation ? "unconfirmed" : "read_failed");
}

type ApiResponseContract<T> = {
  maxBytes?: number;
  readOnly?: boolean;
  expectedStatus?: number;
  schema?: { safeParse(value: unknown): { success: true; data: T } | { success: false } };
};

export async function apiRequest<T>(input: string, init?: RequestInit, fetcher?: ApiFetcher, contract?: ApiResponseContract<T>): Promise<T> {
  const mutation = !contract?.readOnly && !readOnly(init?.method);
  const response = await fetchApiResponse(input, init, fetcher, mutation);
  return readApiResponse(response, contract, mutation);
}

export async function readApiResponse<T>(response: Response, contract?: ApiResponseContract<T>, mutation = false): Promise<T> {
  if (!response.ok) throw await readApiFailure(response, mutation);
  if (contract?.expectedStatus !== undefined && response.status !== contract.expectedStatus) {
    void response.body?.cancel().catch(() => undefined);
    throw invalidApiResponse(response.status, mutation);
  }
  let value: unknown;
  try {
    if (response.status !== 204) value = await readResponseJson(response, contract?.maxBytes ?? 16 * 1024 * 1024);
  } catch (error) {
    const cause = error instanceof ResponseJsonError ? error.causeCode : "response_body_unreadable";
    throw new ApiRequestError(response.status, cause, failureCauseLabel(cause) + ".", "response",
      mutation ? "unconfirmed" : "read_failed");
  }
  if (!contract?.schema) return value as T;
  const parsed = contract.schema.safeParse(value);
  if (!parsed.success) throw invalidApiResponse(response.status, mutation);
  return parsed.data;
}

export function apiErrorMessage(error: unknown, fallback: string, reconciliation = "Check the current state before submitting again.", primaryMessage?: string): string {
  if (!(error instanceof ApiRequestError)) return fallback;
  const fields = Object.entries(error.fieldErrors ?? {}).slice(0, 3).map(([field, messages]) =>
    (field === "request" ? "" : field + " — ") + messages[0]).join(" ");
  const outcome = error.outcome === "unconfirmed" ? " The result is unconfirmed. " + reconciliation : "";
  const requestId=error.requestId??error.runnerEvidence?.incidentId;
  const reference = requestId ? " Reference " + requestId + "." : "";
  const cause = error.execution?.cause ?? error.causeCode ?? error.runnerEvidence?.failureCause ?? error.runnerTransport;
  const detail = cause ? failureCauseLabel(cause) : "";
  const primary = primaryMessage ?? error.message;
  const explanation = detail && !primary.toLowerCase().includes(detail.toLowerCase()) ? " Cause — " + detail + "." : "";
  const secondaryCause = error.execution?.secondaryCause ?? error.runnerEvidence?.secondaryCause;
  const cleanup = secondaryCause ? " Recovery could not be confirmed (" + failureCauseLabel(secondaryCause) + ")." : "";
  return primary + explanation + cleanup + (fields ? " " + fields : "") + outcome + reference;
}
