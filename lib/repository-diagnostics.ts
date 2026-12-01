import type { SessionRecord } from "./auth-core.ts";
import { decryptUserAccessToken, observeDiagnosticRepositoryAccess } from "./auth.ts";
import { getRepositoryAuthorizationConfig, verifyRepositoryAuthorization, type RepositoryAccessContext } from "./repository-authorization.ts";
import { getArtifactBaseRevision, getArtifactRepositoryDiagnostics, inspectArtifactCatalogueCache, inspectCatalogueCacheBinding, refreshObservedArtifactCatalogue } from "./artifacts.ts";
import { validateGitHubAppPrivateKey, type RepositoryCredential, type RepositoryCredentialCapability } from "./github-app.ts";
import { getPublicRepositoryConfiguration, storedRepositoryMatchesPublicConfiguration } from "./public-repository-configuration.ts";
import { artifactReadDiagnostic, ArtifactRepositoryAccessError, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError } from "./artifact-repository.ts";
import { AutomaticCatalogueBudgetExceeded } from "./diagnostic-catalogue-source.ts";
import type { ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import type { CatalogueCacheDiagnostic } from "./artifact-catalogue.ts";
import { classifyCapabilityResult, unknownPermissionCheck as unknownCheck, type PermissionCheck } from "./diagnostics-model.ts";
import { deriveOverallDiagnosticsState } from "./diagnostics-overall.ts";

export { classifyCapabilityResult } from "./diagnostics-model.ts";
export { deriveOverallDiagnosticsState } from "./diagnostics-overall.ts";
export type { PermissionCheck, PermissionReason } from "./diagnostics-model.ts";

type SettingState = "configured" | "missing" | "invalid";
export type RepositoryDiagnostics = {
  generatedAt: string; identity: { login: string; githubId: number; sessionState: "valid" };
  configuration: { backend: "github" | "file" | "invalid"; owner?: string; repository?: string; branch: string; artifactRoot: string; cacheBinding: SettingState; authSecrets: Record<string, SettingState> };
  authorization: { storedState: "authorized"; lastCheckedAt: string; repositoryMatches: boolean | "unknown"; repositoryIdPresent: boolean; installationIdPresent: boolean; liveState: "authorized" | "denied" | "temporarily_unavailable" | "not_checked"; reason?: string; executionDiagnostic?: ExecutionFailureEvidence };
  installation: { state: "detected" | "missing" | "unavailable" | "unknown"; repositoryId?: number; installationId?: number };
  permissions: { contentsRead: PermissionCheck; contentsWrite: PermissionCheck; checkedAt?: string };
  repositoryRevision: { state: "available" | "unavailable" | "unknown"; value?: string; reason?: string; executionDiagnostic?: ExecutionFailureEvidence };
  cache: Omit<CatalogueCacheDiagnostic, "configured" | "state"> & {
    configured: boolean; state: CatalogueCacheDiagnostic["state"] | "unavailable";
    refresh?: "completed" | "failed" | "deferred" | "in_progress";
    refreshReason?: "automatic_refresh_budget" | "cache_refresh_unavailable" | "rate_limited" | "repository_unavailable";
    refreshDiagnostic?: ExecutionFailureEvidence;
  };
  validation: { state: "valid" | "invalid" | "unavailable" | "not_run"; revision?: string; validCount?: number; invalidCount?: number; errors?: Array<{ path: string; code: string; message: string }>; omittedErrorCount?: number; reason?: string; executionDiagnostic?: ExecutionFailureEvidence };
  overall: "healthy" | "pending" | "degraded" | "misconfigured" | "unauthorized" | "invalid_content" | "unavailable";
};

function presence(name: string): SettingState { return process.env[name]?.trim() ? "configured" : "missing"; }
async function safeConfiguration() {
  const publicConfig = getPublicRepositoryConfiguration();
  const names = ["GITHUB_APP_ID", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "SESSION_SECRET"] as const;
  const authSecrets = Object.fromEntries(names.map((name) => [name, presence(name)])) as Record<string, SettingState>;
  if (authSecrets.SESSION_SECRET === "configured" && process.env.SESSION_SECRET!.trim().length < 32) authSecrets.SESSION_SECRET = "invalid";
  if (authSecrets.GITHUB_APP_PRIVATE_KEY === "configured") try { await validateGitHubAppPrivateKey(process.env.GITHUB_APP_PRIVATE_KEY!); } catch { authSecrets.GITHUB_APP_PRIVATE_KEY = "invalid"; }
  return { backend: publicConfig.backend, ...(publicConfig.owner ? { owner: publicConfig.owner } : {}), ...(publicConfig.repository ? { repository: publicConfig.repository } : {}), branch: publicConfig.branch, artifactRoot: publicConfig.root, cacheBinding: await inspectCatalogueCacheBinding(), authSecrets };
}

export type RepositoryAuthenticationDiagnostics = Pick<RepositoryDiagnostics,
  "generatedAt" | "identity" | "configuration" | "authorization" | "installation" | "permissions">;

async function verifyCurrentRepository(session: SessionRecord, verify = verifyRepositoryAuthorization) {
  const stored = session.repositoryAuthorization;
  const publicConfig = getPublicRepositoryConfiguration();
  const repositoryMatches = storedRepositoryMatchesPublicConfiguration(stored, publicConfig);
  let config: ReturnType<typeof getRepositoryAuthorizationConfig> | undefined; try { config = getRepositoryAuthorizationConfig(); } catch { /* safe configuration still returned */ }
  let live: Awaited<ReturnType<typeof verifyRepositoryAuthorization>> | undefined;
  let liveFailure: ExecutionFailureEvidence | undefined;
  if (repositoryMatches === true && config && session.encryptedUserAccessToken && session.tokenIv && (session.userAccessTokenExpiresAt ?? 0) > Date.now()) {
    let cause: ExecutionFailureEvidence["cause"] = "repository_authorization_token_unreadable";
    try {
      const token = await decryptUserAccessToken(session);
      cause = "unknown";
      live = await verify({ id: session.githubId, login: session.login }, token, config);
    } catch {
      liveFailure = {component: "worker", operation: "repository_authorization", cause};
    }
  }
  const definitiveDenial = repositoryMatches === false || Boolean(live && !live.ok && live.reason !== "temporary_unavailable");
  return { repositoryMatches, config, live, liveFailure, definitiveDenial };
}

async function observeRepositoryAccess(session: SessionRecord, verification = verifyCurrentRepository(session)) {
  const generatedAt = new Date().toISOString();
  const stored = session.repositoryAuthorization;
  const [configuration, { repositoryMatches, config, live, liveFailure, definitiveDenial }] =
    await Promise.all([safeConfiguration(), verification]);
  const liveState: RepositoryDiagnostics["authorization"]["liveState"] = live?.ok ? "authorized" :
    live ? (live.reason === "temporary_unavailable" ? "temporarily_unavailable" : "denied") : liveFailure ? "temporarily_unavailable" : "not_checked";
  let access: RepositoryAccessContext | undefined = live?.ok ? live : undefined;
  if (!access && !definitiveDenial && repositoryMatches === true && config && stored.repositoryId && stored.installationId) {
    const { appId, privateKey } = config;
    const { repositoryId, installationId } = stored;
    const credentials = new Map<RepositoryCredentialCapability, Promise<RepositoryCredential>>();
    access = {
      ok: true, owner: stored.owner, repo: stored.repo, login: session.login, githubId: session.githubId,
      repositoryId, installationId, checkedAt: stored.checkedAt,
      installationCredentialProvider(capability) {
        let credential = credentials.get(capability);
        if (!credential) {
          credential = import("./github-app.ts").then(async ({ createGitHubAppJwt, mintInstallationToken }) =>
            mintInstallationToken(installationId, repositoryId, await createGitHubAppJwt(appId, privateKey), capability));
          credentials.set(capability, credential);
        }
        return credential;
      },
    };
  }
  const permissions = { contentsRead: unknownCheck(definitiveDenial ? "prerequisite_invalid" : "not_checked"), contentsWrite: unknownCheck(definitiveDenial ? "prerequisite_invalid" : "not_checked") } as RepositoryDiagnostics["permissions"];
  if (access) { const checks = await Promise.allSettled([access.installationCredentialProvider("read"), access.installationCredentialProvider("write")]); permissions.contentsRead = classifyCapabilityResult(checks[0], [["contents", ["read", "write", "admin"]]]); permissions.contentsWrite = classifyCapabilityResult(checks[1], [["contents", ["write", "admin"]]]); permissions.checkedAt = new Date().toISOString(); }
  const foundation: RepositoryAuthenticationDiagnostics = {
    generatedAt,
    identity: { login: session.login, githubId: session.githubId, sessionState: "valid" },
    configuration,
    authorization: {
      storedState: "authorized", lastCheckedAt: new Date(stored.checkedAt).toISOString(),
      repositoryMatches, repositoryIdPresent: Boolean(stored.repositoryId), installationIdPresent: Boolean(stored.installationId),
      liveState, ...(!live?.ok && live ? { reason: live.reason } : {}),
      ...(!live?.ok && live?.executionDiagnostic ? { executionDiagnostic: live.executionDiagnostic } : {}),
      ...(liveFailure ? { executionDiagnostic: liveFailure } : {}),
    },
    installation: {
      state: live?.ok ? "detected" : live && live.reason === "app_access" ? "missing" : liveState === "temporarily_unavailable" ? "unavailable" : "unknown",
      repositoryId: access?.repositoryId ?? stored.repositoryId, installationId: access?.installationId ?? stored.installationId,
    },
    permissions,
  };
  return { foundation, access, definitiveDenial };
}

type DiagnosticRepositoryAccess = Awaited<ReturnType<typeof observeDiagnosticRepositoryAccess>>;
const catalogueRefreshCooldownMs = 30_000;
const catalogueRefreshStateKey = Symbol.for("adt.repository-diagnostics.catalogue-refresh");
type CatalogueRefreshState = {
  active: Set<string>;
  recent: Map<string, { attemptedAt: number; evidence: RepositoryDiagnostics["cache"] }>;
};
// Next can bundle the page, actions and JSON routes separately. Store only
// claims and safe evidence here so no request waits on another request's I/O.
const isolate = globalThis as typeof globalThis & { [catalogueRefreshStateKey]?: CatalogueRefreshState };
const { active: activeCatalogueRefreshes, recent: recentCatalogueRefresh } = isolate[catalogueRefreshStateKey] ??= {
  active: new Set(), recent: new Map(),
};

function recordCatalogueRefresh(key: string, attemptedAt: number, evidence: RepositoryDiagnostics["cache"]) {
  recentCatalogueRefresh.delete(key);
  if (recentCatalogueRefresh.size >= 32) recentCatalogueRefresh.delete(recentCatalogueRefresh.keys().next().value!);
  recentCatalogueRefresh.set(key, { attemptedAt, evidence });
}

async function observeRepositoryCatalogue(base: ReturnType<typeof observeRepositoryAccess>, readinessAccess: Promise<DiagnosticRepositoryAccess>,
  { includeValidation = false, signal, refreshCatalogue = false, retry = false, onRefresh }: {
    includeValidation?: boolean; signal?: AbortSignal; refreshCatalogue?: boolean; retry?: boolean; onRefresh?: () => void;
  } = {}): Promise<RepositoryDiagnostics> {
  const started = Date.now();
  const { foundation, access, definitiveDenial } = await base;
  const { permissions } = foundation;
  const readStartedAt = Date.now();
  let revision: string | undefined; let revisionReason: string | undefined;
  let revisionDiagnostic: ExecutionFailureEvidence | undefined;
  if (access && foundation.configuration.backend === "github" && permissions.contentsRead.effective === true) {
    try {
      revision = await getArtifactBaseRevision(access);
    } catch (error) {
      revisionReason = error instanceof ArtifactRepositoryAccessError ? "access_denied"
        : error instanceof ArtifactRepositoryUnavailableError && error.status === 429 ? "rate_limited"
        : error instanceof ArtifactRepositoryUnavailableError ? "temporarily_unavailable" : "repository_revision_unavailable";
      if (error instanceof ArtifactRepositoryContentError || error instanceof ArtifactRepositoryUnavailableError) {
        revisionDiagnostic = artifactReadDiagnostic(error);
      }
    }
  }
  let cache: RepositoryDiagnostics["cache"] = access && !definitiveDenial ? await inspectArtifactCatalogueCache(access, revision) : { configured: foundation.configuration.cacheBinding === "configured", state: "unavailable" as const, reason: definitiveDenial ? "authorization_denied" : "repository_identity_invalid" };
  if (access && revision && cache.configured && foundation.configuration.backend === "github" &&
    permissions.contentsRead.effective === true && cache.state !== "degraded" && cache.state !== "unavailable") {
    const authority = await readinessAccess;
    if (authority.state === "authorized") {
      const key = JSON.stringify([authority.access.repositoryId, foundation.configuration.branch, foundation.configuration.artifactRoot, revision]);
      const last = recentCatalogueRefresh.get(key);
      const cooldown = last && Date.now() - last.attemptedAt < catalogueRefreshCooldownMs;
      const recent = !refreshCatalogue || cooldown ? last?.evidence : undefined;
      const matchesRecent = recent && recent.state === cache.state && recent.revision === cache.revision &&
        recent.refreshedAt === cache.refreshedAt;
      if (activeCatalogueRefreshes.has(key)) {
        cache = { ...cache, refresh: "in_progress" };
      } else if (cache.state === "fresh") {
        if (!refreshCatalogue && matchesRecent && recent.refresh === "completed") cache = { ...cache, refresh: "completed" };
      } else if (matchesRecent && !retry) {
        cache = { ...cache, refresh: recent.refresh, refreshReason: recent.refreshReason, refreshDiagnostic: recent.refreshDiagnostic };
      } else if (refreshCatalogue && cache.integrity === "inspection_limited") {
        cache = { ...cache, refresh: "deferred", refreshReason: "automatic_refresh_budget" };
        recordCatalogueRefresh(key, Date.now(), cache);
      } else if (refreshCatalogue && (!recent || retry)) {
        activeCatalogueRefreshes.add(key);
        const attemptedAt = Date.now();
        try {
          onRefresh?.();
          const refreshed = await refreshObservedArtifactCatalogue(access, { revision, readStartedAt });
          if (refreshed.cacheState === "stale" || refreshed.cacheState === "degraded") {
            cache = { ...cache, refresh: "failed",
              refreshReason: refreshed.staleReason ?? "cache_refresh_unavailable",
              refreshDiagnostic: refreshed.staleDiagnostic ?? refreshed.cacheDiagnostic };
          } else {
            revision = refreshed.revision;
            cache = await inspectArtifactCatalogueCache(access, revision);
            cache = cache.state === "fresh" ? { ...cache, refresh: "completed" }
              : { ...cache, refresh: "failed", refreshReason: "cache_refresh_unavailable" };
          }
        } catch (error) {
          const deferred = error instanceof AutomaticCatalogueBudgetExceeded;
          cache = { ...cache, refresh: deferred ? "deferred" : "failed",
            refreshReason: deferred ? "automatic_refresh_budget"
              : error instanceof ArtifactRepositoryUnavailableError && error.status === 429 ? "rate_limited" : "cache_refresh_unavailable",
            refreshDiagnostic: error instanceof ArtifactRepositoryUnavailableError || error instanceof ArtifactRepositoryContentError
              ? artifactReadDiagnostic(error) : undefined };
        } finally {
          activeCatalogueRefreshes.delete(key);
        }
        recordCatalogueRefresh(key, attemptedAt, cache);
      }
    }
  }
  const configuration = {
    ...foundation.configuration,
    cacheBinding: cache.configured ? "configured" as const
      : cache.reason === "cache_binding_missing" ? "missing" as const : foundation.configuration.cacheBinding,
  };
  let validation: RepositoryDiagnostics["validation"] = {
    state: includeValidation ? "unavailable" : "not_run",
    ...(definitiveDenial ? { reason: "authorization_denied" }
      : includeValidation && revisionReason ? { reason: revisionReason, executionDiagnostic: revisionDiagnostic } : {}),
  };
  if (includeValidation && access && revision && !definitiveDenial) {
    try {
      const report = await getArtifactRepositoryDiagnostics(access, revision, signal);
      if (report) validation = { state: report.invalidCount ? "invalid" : "valid", ...report };
    } catch (error) {
      const executionDiagnostic = error instanceof ArtifactRepositoryUnavailableError || error instanceof ArtifactRepositoryContentError
        ? artifactReadDiagnostic(error) : undefined;
      const reason = error instanceof ArtifactRepositoryUnavailableError && error.status === 429 ? "rate_limited"
        : error instanceof ArtifactRepositoryAccessError ? "access_denied" : "repository_unavailable";
      validation = { state: "unavailable", revision, reason, ...(executionDiagnostic ? { executionDiagnostic } : {}) };
    }
  }
  const partial = {
    ...foundation,
    configuration,
    repositoryRevision: revision ? { state: "available" as const, value: revision }
      : { state: access && !definitiveDenial ? "unavailable" as const : "unknown" as const,
        ...(revisionReason ? { reason: revisionReason } : {}), ...(revisionDiagnostic ? { executionDiagnostic: revisionDiagnostic } : {}) },
    cache,
    validation,
  };
  const result: RepositoryDiagnostics = { ...partial, overall: deriveOverallDiagnosticsState(partial) };
  console.info(JSON.stringify({ event: "diagnostics_generated", overall: result.overall, durationMs: Date.now() - started, invalidCount: validation.invalidCount ?? 0 })); return result;
}


function repositoryDiagnosticAuthority(session: SessionRecord) {
  let live: ReturnType<typeof verifyRepositoryAuthorization> | undefined;
  const verify: typeof verifyRepositoryAuthorization = (...args) => (live ??= verifyRepositoryAuthorization(...args));
  const verification = verifyCurrentRepository(session, verify);
  const executionAccess = Promise.all([observeDiagnosticRepositoryAccess(session, verify), verification])
    .then(([authority, { definitiveDenial }]) => definitiveDenial ? { state: "authorization_required" as const } : authority,
      () => ({ state: "unavailable" as const }));
  return { verification, executionAccess };
}

export function observeRuntimeDiagnosticAuthority(session: SessionRecord) {
  return repositoryDiagnosticAuthority(session).executionAccess;
}

export function startRepositoryDiagnostics(session: SessionRecord, options: { refreshCatalogue?: boolean; retryCatalogue?: boolean } = {}) {
  const { verification, executionAccess } = repositoryDiagnosticAuthority(session);
  const base = observeRepositoryAccess(session, verification);
  const catalogueRefresh = Promise.withResolvers<boolean>();
  const report = observeRepositoryCatalogue(base, executionAccess, {
    refreshCatalogue: options.refreshCatalogue, retry: options.retryCatalogue, onRefresh: () => catalogueRefresh.resolve(true),
  });
  return {
    authentication: base.then(({ foundation }) => foundation),
    executionAccess,
    report: report.finally(() => catalogueRefresh.resolve(false)),
    catalogueRefreshStarted: catalogueRefresh.promise,
  };
}

export async function generateRepositoryDiagnostics(session: SessionRecord, options: { includeValidation?: boolean; signal?: AbortSignal } = {}) {
  const { verification, executionAccess } = repositoryDiagnosticAuthority(session);
  return observeRepositoryCatalogue(observeRepositoryAccess(session, verification), executionAccess, options);
}
