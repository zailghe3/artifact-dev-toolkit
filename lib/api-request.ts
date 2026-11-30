import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";

type FailureSource = "transport" | "http" | "response";
type Outcome = "rejected" | "unconfirmed" | "read_failed";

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

  constructor(status: number, code: string | undefined, message: string, source: FailureSource,
    outcome: Outcome, requestId?: string, causeCode?: string, fieldErrors?: Record<string, string[]>) {
    super(message);
    this.status = status;
    this.code = code;
    this.source = source;
    this.outcome = outcome;
    this.requestId = requestId;
    this.causeCode = causeCode;
    this.fieldErrors = fieldErrors;
  }
}

type ApiFetcher = (input: string, init: RequestInit) => Promise<Response>;
const readOnly = (method?: string) => method === undefined || ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());

export async function fetchApiResponse(input: string, init?: RequestInit, fetcher: ApiFetcher = fetch): Promise<Response> {
  const mutation = !readOnly(init?.method);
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
  const diagnostic = object(value.diagnostic);
  const requestId = safeReference(value.requestId) ?? safeReference(diagnostic.requestId);
  const serviceMessage = code === value.error ? undefined : safeMessage(value.error);
  const message = status === 401 ? "Your session could not be verified. Sign in again." :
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
  const knownRejection = diagnostic.dispatched === false ||
    status >= 400 && status < 500 && status !== 408 && (code !== undefined || status === 401 || status === 403);
  return new ApiRequestError(status, code ?? invalidResponse, message, "http",
    knownRejection ? "rejected" : mutation ? "unconfirmed" : "read_failed",
    requestId, safeCode(diagnostic.cause), Object.keys(fieldErrors).length ? fieldErrors : undefined);
}

export function invalidApiResponse(status?: number, mutation = false) {
  return new ApiRequestError(status ?? 0, "response_schema_invalid", "ADT returned a response in an unexpected format.",
    "response", mutation ? "unconfirmed" : "read_failed");
}

export async function apiRequest<T>(input: string, init?: RequestInit, fetcher?: ApiFetcher): Promise<T> {
  const response = await fetchApiResponse(input, init, fetcher);
  if (response.status === 204) return undefined as T;
  try {
    return await response.json() as T;
  } catch (error) {
    const invalidJson = error instanceof SyntaxError;
    throw new ApiRequestError(response.status, invalidJson ? "response_json_invalid" : "response_body_unreadable",
      invalidJson ? "ADT returned invalid JSON." : "The browser could not finish reading the ADT response.",
      "response", readOnly(init?.method) ? "read_failed" : "unconfirmed");
  }
}

export function apiErrorMessage(error: unknown, fallback: string, reconciliation = "Check the current state before submitting again."): string {
  if (!(error instanceof ApiRequestError)) return fallback;
  const fields = Object.entries(error.fieldErrors ?? {}).slice(0, 3).map(([field, messages]) =>
    (field === "request" ? "" : field + " — ") + messages[0]).join(" ");
  const outcome = error.outcome === "unconfirmed" ? " The result is unconfirmed. " + reconciliation : "";
  const reference = error.requestId ? " Reference " + error.requestId + "." : "";
  return error.message + (fields ? " " + fields : "") + outcome + reference;
}
