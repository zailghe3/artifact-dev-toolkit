import type { ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import type { ProviderSafeConfiguration } from "./provider-connection-types.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";

export const ANTHROPIC_ENDPOINT = "https://api.anthropic.com";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const ANTHROPIC_MODELS_URL = `${ANTHROPIC_ENDPOINT}/v1/models`;

const PAGE_SIZE = 100, MAX_PAGES = 10, MAX_MODELS = 1000;
export type AnthropicModelFailure = "authentication_failed" | "permission_denied" | "rate_limited" |
  "provider_unavailable" | "provider_timeout" | "provider_rejected" | "malformed_response" | "model_unavailable";

export class AnthropicModelError extends Error {
  readonly code: AnthropicModelFailure;
  readonly executionEvidence?: ExecutionFailureEvidence;

  constructor(code: AnthropicModelFailure, executionEvidence?: ExecutionFailureEvidence) {
    super(code);
    this.code = code;
    this.executionEvidence = executionEvidence;
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const validId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value);

function failure(code: AnthropicModelFailure, cause: ExecutionFailureEvidence["cause"], upstreamStatus?: number) {
  return new AnthropicModelError(code, { cause, operation: "provider_discovery",
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
  });
}

async function request(
  url: string, credential: string, configuration: ProviderSafeConfiguration | undefined,
  fetcher: typeof fetch, timeoutMs: number, lookup = false,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const workspaceId = configuration?.workspaceId;
  try {
    let response: Response;
    try {
      response = await fetcher(url, {
        method: "GET", redirect: "manual", signal: controller.signal,
        headers: { authorization: `Bearer ${credential}`, "anthropic-version": ANTHROPIC_API_VERSION, accept: "application/json",
          ...(workspaceId ? { "anthropic-workspace-id": workspaceId } : {}),
        },
      });
    } catch (error) {
      const { reason } = classifyTransportException(error);
      const timedOut = controller.signal.aborted || reason === "timeout" || reason === "aborted";
      throw failure(timedOut ? "provider_timeout" : "provider_unavailable", timedOut ? "timeout" : reason);
    }

    const { status } = response;
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      const code = status === 401 ? "authentication_failed" : status === 403 ? "permission_denied"
        : status === 429 ? "rate_limited" : status >= 500 ? "provider_unavailable"
          : lookup && status === 404 ? "model_unavailable" : "provider_rejected";
      throw failure(code, "http_rejected", status);
    }

    let body: unknown;
    try {
      body = await readResponseJson(response, 1_048_576);
    } catch (error) {
      if (controller.signal.aborted) throw failure("provider_timeout", "timeout", status);
      throw failure("malformed_response", error instanceof ResponseJsonError ? error.causeCode : "response_body_unreadable", status);
    }
    if (!object(body)) throw failure("malformed_response", "response_schema_invalid", status);
    return { body, status };
  } finally {
    clearTimeout(timer);
  }
}

export async function listAnthropicModels(
  credential: string, configuration?: ProviderSafeConfiguration, fetcher: typeof fetch = fetch, timeoutMs = 10_000,
) {
  const ids = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(ANTHROPIC_MODELS_URL);
    url.searchParams.set("limit", String(PAGE_SIZE));
    if (after) url.searchParams.set("after_id", after);
    const { body, status } = await request(url.toString(), credential, configuration, fetcher, timeoutMs);
    if (!Array.isArray(body.data)) throw failure("malformed_response", "response_schema_invalid", status);
    for (const item of body.data) {
      if (!object(item) || !validId(item.id)) throw failure("malformed_response", "response_schema_invalid", status);
      ids.add(item.id);
      if (ids.size >= MAX_MODELS) return [...ids];
    }
    if (body.has_more === false) return [...ids];
    if (body.has_more !== true || !validId(body.last_id) || body.last_id === after) {
      throw failure("malformed_response", "response_schema_invalid", status);
    }
    after = body.last_id;
  }
  throw failure("malformed_response", "response_schema_invalid");
}

export async function validateAnthropicModel(
  credential: string, model: string, configuration?: ProviderSafeConfiguration, fetcher: typeof fetch = fetch, timeoutMs = 10_000,
) {
  const { body, status } = await request(`${ANTHROPIC_MODELS_URL}/${encodeURIComponent(model)}`, credential, configuration, fetcher, timeoutMs, true);
  if (!validId(body.id)) throw failure("malformed_response", "response_schema_invalid", status);
}
