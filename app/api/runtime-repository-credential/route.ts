import { getCloudflareContext } from "@opennextjs/cloudflare";
import { repositoryBrokerRequestSchema, repositoryBrokerCauseSchema, RUNTIME_REPOSITORY_BROKER_PATH } from "@/adt-runtime/src/runtime-control-contract";
import { runtimeControl, RuntimeManagementError } from "@/lib/runtime-service-client";
import { runtimeRequestId, signedHeaders } from "@/lib/adt-runtime-client";
import { constantTimeEqual, noStoreHeaders } from "@/lib/auth-core";
import { readBoundedText } from "@/lib/bounded-json";
import { brokerRepositoryCredential } from "@/lib/runtime-repository-authority";
import { AuthenticationConfigurationError } from "@/lib/auth-configuration";
import { InstallationCredentialError } from "@/lib/github-app";
import { GitHubHttpError, GitHubRequestTimeoutError } from "@/lib/github-request";
import { classifyTransportException } from "@/lib/safe-transport-exception";

const expiration = 5 * 60_000;
type BrokerCause = (typeof repositoryBrokerCauseSchema.options)[number];
function reject(code: string, status: number) {
  return Response.json({ protocolVersion: "adt-runtime-v1", ok: false, code }, { status, headers: noStoreHeaders });
}

function githubFailure(error: unknown): BrokerCause {
  if (error instanceof AuthenticationConfigurationError) return "github_app_configuration_invalid";
  if (error instanceof GitHubRequestTimeoutError) return "github_timeout";
  if (error instanceof InstallationCredentialError) {
    const causes:Partial<Record<NonNullable<InstallationCredentialError["causeCode"]>,BrokerCause>>={
      timeout:"github_timeout",dns_failure:"github_dns_failure",tls_failure:"github_tls_failure",connection_refused:"github_connection_refused",
      network_connection_lost:"github_connection_lost",response_json_invalid:"github_response_json_invalid",
      response_schema_invalid:"github_response_schema_invalid",response_body_unreadable:"github_response_body_unreadable",
      response_too_large:"github_response_too_large",
    };
    const cause=error.causeCode&&causes[error.causeCode];
    if(cause)return cause;
    switch (error.category) {
      case "authentication_failed": return "github_authentication_rejected";
      case "installation_missing": return "github_installation_missing";
      case "capability_request_rejected": return "github_credential_rejected";
      case "rate_limited": return "github_rate_limited";
      case "malformed_response": return "github_response_invalid";
      case "temporarily_unavailable": return "github_unavailable";
      default: return "github_credential_rejected";
    }
  }
  if (error instanceof GitHubHttpError) {
    if (error.status === 401) return "github_authentication_rejected";
    if (error.status === 429) return "github_rate_limited";
    if (error.status === 403 || error.status === 404) return "github_credential_rejected";
    if (error.status >= 500) return "github_unavailable";
  }
  if (error instanceof SyntaxError) return "github_response_invalid";
  const { reason } = classifyTransportException(error);
  if (reason === "timeout") return "github_timeout";
  if (["dns_failure", "connection_refused", "tls_failure", "network_connection_lost", "fetch_type_error"].includes(reason)) return "github_unavailable";
  return "broker_dispatch_failed";
}

export async function POST(request: Request) {
  const timestamp = request.headers.get("x-adt-timestamp") ?? "";
  const nonce = request.headers.get("x-adt-nonce") ?? "";
  const signature = request.headers.get("x-adt-signature") ?? "";
  const digest = request.headers.get("x-adt-content-sha256") ?? "";
  const now = Date.now();
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > expiration ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !/^[A-Za-z0-9_-]{43}$/.test(digest) ||
      request.headers.get("x-adt-protocol") !== "adt-runtime-v1") return reject("permission_denied", 401);
  const { env } = await getCloudflareContext({ async: true });
  const secret = env.ADT_RUNTIME_AUTH_SECRET;
  if (!secret || secret.length < 32) return reject("permission_denied", 401);

  let body: string;
  try {
    body = await readBoundedText(request, 8192);
    const expected = await signedHeaders(secret, "POST", RUNTIME_REPOSITORY_BROKER_PATH, body, nonce, timestamp);
    if (!constantTimeEqual(expected["x-adt-signature"], signature) ||
        !constantTimeEqual(expected["x-adt-content-sha256"], digest)) {
      return reject("permission_denied", 401);
    }
  } catch (error) {
    if (error instanceof Error && ["invalid_json", "body_too_large"].includes(error.message)) return reject("invalid_request", 400);
    return reject("permission_denied", 401);
  }

  const requestId = await runtimeRequestId(nonce);
  const fail = (code: string, status: number, cause: BrokerCause) => {
    console.info(JSON.stringify({ event: "worker_repository_broker_failed", requestId, httpStatus: status, code, cause }));
    return Response.json({ protocolVersion: "adt-runtime-v1", ok: false, code, cause }, { status, headers: noStoreHeaders });
  };
  let parsed: ReturnType<typeof repositoryBrokerRequestSchema.safeParse>;
  try { parsed = repositoryBrokerRequestSchema.safeParse(JSON.parse(body)); }
  catch { return fail("invalid_request", 400, "broker_request_invalid"); }
  if (!parsed.success) return fail("invalid_request", 400, "broker_request_invalid");
  let claimed: boolean;
  try {
    claimed = await runtimeControl<boolean>({ baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret: secret },
      { operation: "broker.claim", nonce, timestamp: Number(timestamp) });
  } catch (error) {
    const storage = error instanceof RuntimeManagementError && ["storage", "nonce"].includes(error.observation.stage);
    return fail("github_broker_unavailable", 503, storage ? "broker_replay_storage_unavailable" : "broker_claim_unverified");
  }
  if (claimed !== true) return fail("permission_denied", 401, "broker_replay_rejected");
  try {
    const secrets = env as unknown as Record<string,string>;
    if (!secrets.GITHUB_APP_ID || !secrets.GITHUB_APP_PRIVATE_KEY)
      return fail("github_broker_unavailable", 503, "github_app_configuration_invalid");
    const result = await brokerRepositoryCredential(parsed.data, secrets);
    return Response.json({ protocolVersion: "adt-runtime-v1", ok: true, result }, { headers: noStoreHeaders });
  } catch (error) {
    if (error instanceof Error && error.message === "permission_denied") return fail("permission_denied", 403, "broker_authority_denied");
    return fail("github_broker_unavailable", 503, githubFailure(error));
  }
}
