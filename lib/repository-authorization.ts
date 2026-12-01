import { noStoreHeaders, type SessionRecord } from "./auth-core.ts";
import { createGitHubAppJwt, getConfiguredRepository, getRepositoryInstallation, GitHubResponseShapeError, mintInstallationToken, type GitHubAppConfig, type RepositoryCredential, type RepositoryCredentialCapability } from "./github-app.ts";
import { ResponseJsonError } from "./bounded-json.ts";
import { GitHubHttpError, GitHubRequestTimeoutError } from "./github-request.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";
import type { ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { AuthenticationConfigurationError, requireAuthenticationValues } from "./auth-configuration.ts";
import {DEFAULT_ARTIFACT_ROOT} from "./artifact-contract.ts";

export const authorizationFreshnessMs = 7 * 60 * 1000;
export type RepositoryAuthorizationFailureReason = "configuration" | "allowlist" | "app_access" | "user_access" | "temporary_unavailable";
export type RepositoryAuthorizationStatus =
  | { ok: true; owner: string; repo: string; login: string; githubId: number; repositoryId: number; installationId: number; checkedAt: number; installationCredentialProvider: (capability: RepositoryCredentialCapability) => Promise<RepositoryCredential> }
  | { ok: false; reason: RepositoryAuthorizationFailureReason; message: string; temporary?: boolean; executionDiagnostic?: ExecutionFailureEvidence };
export type RepositoryAccessContext = Extract<RepositoryAuthorizationStatus, { ok: true }>;

export function authorizationRequiresRevalidation(authorization: SessionRecord["repositoryAuthorization"], now = Date.now()) {
  return authorization.denialReason === "temporary_unavailable" || now - authorization.checkedAt >= authorizationFreshnessMs;
}

export function shouldRetainUserToken(status: RepositoryAuthorizationStatus) {
  return status.ok || status.reason === "temporary_unavailable";
}

export class RepositoryAccessError extends Error {
  readonly reason: RepositoryAuthorizationFailureReason;
  constructor(reason: RepositoryAuthorizationFailureReason) {
    super(repositoryAccessDeniedMessages[reason]);
    this.reason = reason;
    this.name = "RepositoryAccessError";
  }
}

export const repositoryAccessDeniedMessages: Record<RepositoryAuthorizationFailureReason, string> = {
  configuration: "Artifact repository access is not configured. Contact an administrator.",
  allowlist: "Your GitHub account is not on the artifact library allowlist.",
  app_access: "The GitHub App is not installed with access to the configured artifact repository.",
  user_access: "Your GitHub account is not authorised for the configured artifact repository.",
  temporary_unavailable: "Artifact repository authorisation is temporarily unavailable. Please try again later.",
};

export function parseAllowedGitHubLogins(value = process.env.GITHUB_ARTIFACT_ALLOWED_LOGINS ?? "") { return value.split(",").map((login) => login.trim().toLowerCase()).filter(Boolean); }

export function getRepositoryAuthorizationConfig(): GitHubAppConfig {
  const required = ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_ARTIFACT_REPOSITORY_OWNER", "GITHUB_ARTIFACT_REPOSITORY_NAME"] as const;
  const values = requireAuthenticationValues(required);
  return { appId: values.GITHUB_APP_ID, clientId: values.GITHUB_APP_CLIENT_ID, clientSecret: values.GITHUB_APP_CLIENT_SECRET, privateKey: values.GITHUB_APP_PRIVATE_KEY, owner: values.GITHUB_ARTIFACT_REPOSITORY_OWNER, repo: values.GITHUB_ARTIFACT_REPOSITORY_NAME, branch: process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH?.trim() || "main", rootPath: DEFAULT_ARTIFACT_ROOT, allowedLogins: parseAllowedGitHubLogins() };
}
export function getGitHubAppIdentityConfig():Pick<GitHubAppConfig,"appId"|"privateKey">{const config=getRepositoryAuthorizationConfig();return{appId:config.appId,privateKey:config.privateKey}}

function classify(error: unknown): RepositoryAuthorizationFailureReason {
  const status = (error as { status?: number }).status;
  if (status === 401 || status === 403 || status === 404) return "app_access";
  if (status === 429 || (typeof status === "number" && status >= 500) || !status) return "temporary_unavailable";
  return "configuration";
}

export function repositoryAuthorizationRequestDiagnostic(error: unknown): ExecutionFailureEvidence | undefined {
  const context = { component: "github", operation: "repository_authorization" } as const;
  if (error instanceof GitHubHttpError) return { ...context,
    cause: error.status >= 300 && error.status < 400 ? "unexpected_redirect" : "http_rejected", upstreamStatus: error.status };
  if (error instanceof GitHubRequestTimeoutError) return { ...context, cause: "timeout" };
  if (error instanceof ResponseJsonError) return { ...context, cause: error.causeCode, upstreamStatus: error.upstreamStatus };
  if (error instanceof GitHubResponseShapeError) return { ...context, cause: "response_schema_invalid" };
  const { reason } = classifyTransportException(error);
  if (reason !== "unknown") return { ...context, cause: reason };
}

export async function verifyRepositoryAuthorization(user: { id: number; login: string }, userAccessToken: string, config = getRepositoryAuthorizationConfig(), fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<RepositoryAuthorizationStatus> {
  const login = user.login.toLowerCase();
  if (config.allowedLogins.length > 0 && !config.allowedLogins.includes(login)) return { ok: false, reason: "allowlist", message: repositoryAccessDeniedMessages.allowlist };

  try {
    let repo;
    try { repo = await getConfiguredRepository(config, userAccessToken, fetchImpl); } catch (error) { const status = (error as { status?: number }).status; if (status === 401 || status === 403 || status === 404) return { ok: false, reason: "user_access", message: repositoryAccessDeniedMessages.user_access }; throw error; }
    if (repo.name.toLowerCase() !== config.repo.toLowerCase() || repo.owner.login.toLowerCase() !== config.owner.toLowerCase()) return { ok: false, reason: "user_access", message: repositoryAccessDeniedMessages.user_access };
    const appJwt = await createGitHubAppJwt(config.appId, config.privateKey);
    const installation = await getRepositoryInstallation(config, appJwt, fetchImpl);
    const tokenPromises = new Map<RepositoryCredentialCapability, Promise<RepositoryCredential>>();
    const provider = (capability: RepositoryCredentialCapability) => {
      let credential = tokenPromises.get(capability);
      if (!credential) {
        credential = (async () => {
          const capabilityJwt = await createGitHubAppJwt(config.appId, config.privateKey);
          return mintInstallationToken(installation.id, repo.id, capabilityJwt, capability, fetchImpl);
        })();
        tokenPromises.set(capability, credential);
      }
      return credential;
    };
    return { ok: true, owner: config.owner, repo: config.repo, login: user.login, githubId: user.id, repositoryId: repo.id, installationId: installation.id, checkedAt: now, installationCredentialProvider: provider };
  } catch (error) {
    if (error instanceof AuthenticationConfigurationError) throw error;
    const reason = classify(error);
    const executionDiagnostic = reason === "temporary_unavailable" ? repositoryAuthorizationRequestDiagnostic(error) : undefined;
    return { ok: false, reason, message: repositoryAccessDeniedMessages[reason], temporary: reason === "temporary_unavailable",
      ...(executionDiagnostic ? { executionDiagnostic } : {}) };
  }
}

export function createRepositoryAuthorizationRecord(status: Extract<RepositoryAuthorizationStatus, { ok: true }>, now = status.checkedAt) {
  return { state: "authorized" as const, owner: status.owner, repo: status.repo, login: status.login, githubId: status.githubId, repositoryId: status.repositoryId, installationId: status.installationId, checkedAt: now };
}

export function createDeniedAuthorizationRecord(sessionLike: { githubId: number; login: string }, reason: RepositoryAuthorizationFailureReason, config = getRepositoryAuthorizationConfig(), now = Date.now()) {
  return { state: "denied" as const, denialReason: reason, owner: config.owner, repo: config.repo, login: sessionLike.login, githubId: sessionLike.githubId, checkedAt: now };
}

export function storedAuthorizationMatchesConfig(session: SessionRecord, config = getRepositoryAuthorizationConfig()) {
  const auth = session.repositoryAuthorization;
  return auth.githubId === session.githubId && auth.login.toLowerCase() === session.login.toLowerCase() && auth.owner.toLowerCase() === config.owner.toLowerCase() && auth.repo.toLowerCase() === config.repo.toLowerCase();
}

export function authorizationDeniedResponse(reason: RepositoryAuthorizationFailureReason, executionDiagnostic?: ExecutionFailureEvidence) {
  const status = reason === "temporary_unavailable" ? 503 : 403;
  return Response.json({ error: "Repository authorisation required", reason, message: repositoryAccessDeniedMessages[reason],
    ...(reason === "temporary_unavailable" && executionDiagnostic ? { executionDiagnostic: { ...executionDiagnostic, outcome: "not_started" } } : {}),
  }, { status, headers: noStoreHeaders });
}
