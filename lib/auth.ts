import {withApiMutationOutcome} from "./api-request.ts";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { cache } from "react";
import {
  constantTimeEqual,
  cookieNames,
  cookieOptions,
  isOAuthState,
  isPkceVerifier,
  isSessionId,
  noStoreHeaders,
  oauthStateTtlSeconds,
  randomToken,
  safeReturnTo,
  sessionTtlSeconds,
  validateGitHubUser,
  type GitHubUser,
  type SessionRecord,
} from "@/lib/auth-core";

import { findSession, insertSession, revokeSessionId, updateSessionAuthorization, type D1DatabaseBinding } from "@/lib/auth-session-store";
import {
  authorizationDeniedResponse,
  authorizationRequiresRevalidation,
  createDeniedAuthorizationRecord,
  createRepositoryAuthorizationRecord,
  getRepositoryAuthorizationConfig,
  repositoryAuthorizationRequestDiagnostic,
  storedAuthorizationMatchesConfig,
  shouldRetainUserToken,
  verifyRepositoryAuthorization,
  type RepositoryAccessContext,
  type RepositoryAuthorizationStatus,
} from "@/lib/repository-authorization";
import { createPkceChallenge, GitHubResponseShapeError, githubHeaders, githubJson } from "@/lib/github-app";
import { getOAuthExchangeConfig, getSessionSecurityConfig, validateProductionAuthReadiness, validateTokenEncryptionKey } from "@/lib/auth-configuration";
import { getPublicRepositoryConfiguration, storedRepositoryMatchesPublicConfiguration } from "@/lib/public-repository-configuration";
import { browserMutationRejection } from "@/lib/request-origin";

let testSessionDatabase: D1DatabaseBinding | undefined;

export function setTestSessionDatabase(database: D1DatabaseBinding | undefined) {
  testSessionDatabase = database;
}

async function getSessionDatabase() {
  if (testSessionDatabase) return testSessionDatabase;
  const { env } = await getCloudflareContext({ async: true });
  const database = (env as CloudflareEnv & { AUTH_SESSIONS_DB?: D1DatabaseBinding }).AUTH_SESSIONS_DB;
  if (!database) throw new Error("Missing Cloudflare D1 binding: AUTH_SESSIONS_DB");
  return database;
}

async function storeSession(session: SessionRecord) {
  const database = await getSessionDatabase();
  await insertSession(database, getSessionSecurityConfig().sessionSecret, session);
}

async function loadSession(id: string) {
  const database = await getSessionDatabase();
  return findSession(database, getSessionSecurityConfig().sessionSecret, id);
}

async function revokeSession(id: string) {
  const database = await getSessionDatabase();
  await revokeSessionId(database, getSessionSecurityConfig().sessionSecret, id);
}

async function persistAuthorization(session: SessionRecord) {
  const database = await getSessionDatabase();
  await updateSessionAuthorization(database, getSessionSecurityConfig().sessionSecret, session);
}

export { validateTokenEncryptionKey } from "@/lib/auth-configuration";

async function importTokenEncryptionKey() {
  const bytes = validateTokenEncryptionKey(getSessionSecurityConfig().tokenEncryptionKey);
  return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptUserAccessToken(token: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await importTokenEncryptionKey(), new TextEncoder().encode(token));
  return { encryptedUserAccessToken: btoa(String.fromCharCode(...new Uint8Array(encrypted))), tokenIv: btoa(String.fromCharCode(...iv)) };
}

export async function decryptUserAccessToken(session: SessionRecord) {
  if (!session.encryptedUserAccessToken || !session.tokenIv) throw new Error("missing_user_token");
  const data = Uint8Array.from(atob(session.encryptedUserAccessToken), (char) => char.charCodeAt(0));
  const iv = Uint8Array.from(atob(session.tokenIv), (char) => char.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await importTokenEncryptionKey(), data);
  return new TextDecoder().decode(plain);
}


export async function createOAuthStart(returnTo: string | null) {
  const { clientId } = await validateProductionAuthReadiness();
  const state = randomToken();
  const verifier = randomToken(48);
  const challenge = await createPkceChallenge(verifier);
  const cookieStore = await cookies();
  const names = cookieNames();
  cookieStore.set(names.state, state, cookieOptions(oauthStateTtlSeconds));
  cookieStore.set(names.returnTo, safeReturnTo(returnTo), cookieOptions(oauthStateTtlSeconds));
  cookieStore.set(names.pkce, verifier, cookieOptions(oauthStateTtlSeconds));
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  return authorizeUrl;
}


export async function consumeOAuthState(state: string | null) {
  const cookieStore = await cookies();
  const names = cookieNames();
  const expected = cookieStore.get(names.state)?.value;
  if (!isOAuthState(state) || !isOAuthState(expected) || !constantTimeEqual(state, expected)) {
    return { valid: false, returnTo: "/" };
  }
  const returnTo = safeReturnTo(cookieStore.get(names.returnTo)?.value ?? null);
  const pkceVerifier = cookieStore.get(names.pkce)?.value;
  for (const name of [names.state, names.returnTo, names.pkce]) cookieStore.set(name, "", cookieOptions(0));
  return { valid: isPkceVerifier(pkceVerifier), returnTo, pkceVerifier };
}

export async function exchangeGitHubCode(code: string, pkceVerifier: string) {
  const { clientId, clientSecret } = getOAuthExchangeConfig();
  const config = getRepositoryAuthorizationConfig();
  let userAccessToken: string, userTokenExpiresAt: number;
  function failure(error:unknown,category:"token_exchange"|"identity_lookup"){
    return Object.assign(new Error("oauth_flow_failed"),{category,executionEvidence:repositoryAuthorizationRequestDiagnostic(error)});
  }
  try {
    const value = await githubJson<{ access_token?: unknown; expires_in?: unknown }>(fetch, "https://github.com/login/oauth/access_token", {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, code_verifier: pkceVerifier }),
    });
    if (typeof value?.access_token !== "string" || !value.access_token || value.access_token.length > 2048 || /[^\x21-\x7e]/.test(value.access_token)) throw new GitHubResponseShapeError();
    userAccessToken = value.access_token;
    const expiresIn = typeof value.expires_in === "number" && Number.isFinite(value.expires_in) ? value.expires_in : sessionTtlSeconds;
    userTokenExpiresAt = Date.now() + Math.max(1, Math.min(expiresIn, sessionTtlSeconds)) * 1000;
  } catch(error) { throw failure(error,"token_exchange"); }
  let user: GitHubUser;
  try {
    const identity=await githubJson(fetch, "https://api.github.com/user", { headers: githubHeaders(userAccessToken) });
    try {user=validateGitHubUser(identity);}catch{throw new GitHubResponseShapeError();}
  } catch(error) { throw failure(error,"identity_lookup"); }
  const repositoryAuthorization = await verifyRepositoryAuthorization(user, userAccessToken, config);
  return { user, repositoryAuthorization, userAccessToken, userTokenExpiresAt };
}


export async function createSession(user: GitHubUser, repositoryAuthorization: RepositoryAuthorizationStatus, userAccessToken?: string, userTokenExpiresAt = Date.now() + sessionTtlSeconds * 1000) {
  const config = getRepositoryAuthorizationConfig();
  const retainUserToken = shouldRetainUserToken(repositoryAuthorization);
  const tokenFields = retainUserToken && userAccessToken ? await encryptUserAccessToken(userAccessToken) : {};
  const expiresAt = Math.min(Date.now() + sessionTtlSeconds * 1000, userTokenExpiresAt);
  const session: SessionRecord = { id: randomToken(48), githubId: user.id, login: user.login, name: user.name, avatarUrl: user.avatar_url, createdAt: Date.now(), expiresAt, repositoryAuthorization: repositoryAuthorization.ok ? createRepositoryAuthorizationRecord(repositoryAuthorization) as SessionRecord["repositoryAuthorization"] : createDeniedAuthorizationRecord({ githubId: user.id, login: user.login }, repositoryAuthorization.reason, config), userAccessTokenExpiresAt: retainUserToken ? userTokenExpiresAt : undefined, ...tokenFields };
  await storeSession(session);
  const cookieStore = await cookies();
  cookieStore.set(cookieNames().session, session.id, cookieOptions(Math.floor((expiresAt - Date.now()) / 1000)));
  return session;
}


export async function getSession() {
  const cookieStore = await cookies();
  const id = cookieStore.get(cookieNames().session)?.value;
  if (!isSessionId(id)) return undefined;
  const session = await loadSession(id);
  if (!session) return undefined;
  return session;
}

export const getRenderSession = cache(getSession);

export async function requireAuth(returnTo = "/") {
  const session = await getRenderSession();
  if (!session) redirect(`/sign-in?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}`);
  return session;
}

export async function requireRepositoryAuthorization(returnTo = "/") {
  return (await requireRepositoryAccess(returnTo)).session;
}

async function resolveRepositoryAccess(session: SessionRecord, now = Date.now(), forceRevalidation = false, observation?: { verify: typeof verifyRepositoryAuthorization }): Promise<{ session: SessionRecord; access?: RepositoryAccessContext; failure?: RepositoryAuthorizationStatus & { ok: false }; reauthenticate?: boolean; refreshed: boolean }> {
  const config = getRepositoryAuthorizationConfig();
  const auth = session.repositoryAuthorization;
  const matches = storedAuthorizationMatchesConfig(session, config);
  const stale = forceRevalidation || authorizationRequiresRevalidation(auth, now);
  if (!matches) {
    const failure = { ok: false as const, reason: "configuration" as const, message: "Repository access is not authorised." };
    if (observation) return { session, failure, refreshed: false };
    try {
      session.repositoryAuthorization = createDeniedAuthorizationRecord(session, "configuration", config, now);
      await persistAuthorization(session);
    } catch { return { session, failure: { ok: false, reason: "temporary_unavailable", message: "Repository authorisation is temporarily unavailable." }, refreshed: false }; }
    return { session, failure, refreshed: false };
  }
  if (!stale && (auth.state !== "authorized" || !Number.isSafeInteger(auth.repositoryId) || !Number.isSafeInteger(auth.installationId))) {
    return { session, failure: { ok: false, reason: auth.denialReason ?? "configuration", message: "Repository access is not authorised." }, refreshed: false };
  }
  let status: RepositoryAuthorizationStatus;
  let refreshed = false;
  if (stale) {
    if (!session.encryptedUserAccessToken || !session.tokenIv || !session.userAccessTokenExpiresAt || session.userAccessTokenExpiresAt <= now) {
      if (!observation) await revokeSession(session.id);
      return { session, reauthenticate: true, refreshed: false };
    }
    let token: string;
    try { token = await decryptUserAccessToken(session); } catch { if (!observation) await revokeSession(session.id); return { session, reauthenticate: true, refreshed: false }; }
    status = await (observation?.verify ?? verifyRepositoryAuthorization)({ id: session.githubId, login: session.login }, token, config, fetch, now);
    if (observation) return status.ok
      ? { session, access: status, refreshed: true }
      : { session, failure: status, refreshed: true };
    refreshed = true;
    session.repositoryAuthorization = status.ok ? createRepositoryAuthorizationRecord(status, now) : createDeniedAuthorizationRecord(session, status.reason, config, now);
    try {
      await persistAuthorization(session);
    } catch {
      const existing = status.ok ? undefined : status.executionDiagnostic;
      const executionDiagnostic = existing
        ? { ...existing, secondaryCause: "repository_authorization_storage_failed" as const }
        : { component: "worker" as const, operation: "repository_authorization" as const, cause: "repository_authorization_storage_failed" as const };
      return { session, failure: { ok: false, reason: "temporary_unavailable",
        message: "Repository authorisation is temporarily unavailable.", executionDiagnostic }, refreshed };
    }
    console.info(JSON.stringify({ event: "repository_authorization_refreshed", owner: config.owner, repository: config.repo, authorizationState: session.repositoryAuthorization.state, refreshed: true, reason: status.ok ? undefined : status.reason }));
    if (!status.ok) return { session, failure: status, refreshed };
  } else {
    const credentialPromises = new Map<import("@/lib/github-app").RepositoryCredentialCapability, Promise<import("@/lib/github-app").RepositoryCredential>>();
    status = { ok: true, owner: auth.owner, repo: auth.repo, login: session.login.toLowerCase(), githubId: session.githubId, repositoryId: auth.repositoryId!, installationId: auth.installationId!, checkedAt: auth.checkedAt, installationCredentialProvider: (capability) => {
      let credential = credentialPromises.get(capability);
      if (credential) return credential;
      credential = (async () => {
      const appJwt = await import("@/lib/github-app").then(({ createGitHubAppJwt }) => createGitHubAppJwt(config.appId, config.privateKey));
      const minted = await import("@/lib/github-app").then(({ mintInstallationToken }) => mintInstallationToken(auth.installationId!, auth.repositoryId!, appJwt, capability));
      if (!minted.token) throw new Error("installation_token_unavailable");
      return minted;
      })();
      credentialPromises.set(capability, credential);
      return credential;
    } };
  }
  return { session, access: status as RepositoryAccessContext, refreshed };
}

/** Resolve the same repository authority used by protected operations without modifying the session. */
export async function observeDiagnosticRepositoryAccess(session: SessionRecord, verify = verifyRepositoryAuthorization) {
  const result = await resolveRepositoryAccess(session, Date.now(), false, { verify });
  return result.access ? { state: "authorized" as const, access: result.access }
    : { state: result.failure?.reason === "temporary_unavailable" ? "unavailable" as const : "authorization_required" as const };
}

export async function requireRepositoryAccess(returnTo = "/") {
  const session = await requireAuth(returnTo);
  const result = await resolveRepositoryAccess(session);
  if (result.reauthenticate) redirect(`/sign-in?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}`);
  if (!result.access) redirect("/access-denied");
  return { session: result.session, access: result.access };
}

export function hasStoredDiagnosticsAccess(session: SessionRecord) {
  const auth = session.repositoryAuthorization;
  const match = storedRepositoryMatchesPublicConfiguration(auth, getPublicRepositoryConfiguration());
  return auth.state === "authorized"
    && Number.isSafeInteger(auth.repositoryId) && auth.repositoryId! > 0
    && Number.isSafeInteger(auth.installationId) && auth.installationId! > 0
    && auth.githubId === session.githubId && auth.login.toLowerCase() === session.login.toLowerCase()
    && match !== false;
}

/** Stored-authorisation-only gate for observational diagnostics. No refresh, persistence, or revocation. */
export async function requireDiagnosticsAccess(returnTo = "/diagnostics") {
  const session = await requireAuth(returnTo);
  if (!hasStoredDiagnosticsAccess(session)) redirect("/access-denied");
  return session;
}

export async function requireApiDiagnosticsAccess(request: Request): Promise<SessionRecord | Response> {
  const session = await getSession();
  if (!session) { const signInUrl = new URL("/sign-in", request.url); signInUrl.searchParams.set("returnTo", "/diagnostics"); return NextResponse.json({ error: "Authentication required", code: "authentication_required", signInUrl: signInUrl.toString() }, { status: 401, headers: noStoreHeaders }); }
  if (!hasStoredDiagnosticsAccess(session)) return NextResponse.json({ error: "Repository authorisation required", code: "repository_authorization_denied" }, { status: 403, headers: noStoreHeaders });
  return session;
}

export async function requireApiRepositoryAccess(request: Request, options: {fresh?:boolean;mutationFormat?:"binary"} = {}): Promise<{ access: RepositoryAccessContext; session: SessionRecord } | Response> {
  const rejected = browserMutationRejection(request, options.mutationFormat);
  if (rejected) return withApiMutationOutcome(rejected,"rejected");
  const session = await getSession();
  if (session) {
    const canSeeDiagnostics = hasStoredDiagnosticsAccess(session);
    const result = await resolveRepositoryAccess(session, Date.now(), options.fresh === true);
    if (result.access) return { access: result.access, session: result.session };
    if (!result.reauthenticate) return withApiMutationOutcome(authorizationDeniedResponse(
      result.failure?.reason ?? "configuration", canSeeDiagnostics ? result.failure?.executionDiagnostic : undefined), "rejected");
  }
  const signInUrl = new URL("/sign-in", request.url);
  const requestUrl = new URL(request.url);
  signInUrl.searchParams.set("returnTo", safeReturnTo(requestUrl.pathname + requestUrl.search));
  return withApiMutationOutcome(NextResponse.json({error:"Authentication required",signInUrl:signInUrl.toString()},
    {status:401,headers:noStoreHeaders}),"rejected");
}

export async function requireApiAuth(request: Request) {
  const result = await requireApiRepositoryAccess(request);
  return result instanceof Response ? result : undefined;
}

export async function destroySession() {
  const cookieStore = await cookies();
  const id = cookieStore.get(cookieNames().session)?.value;
  if (isSessionId(id)) await revokeSession(id);
  cookieStore.set(cookieNames().session, "", cookieOptions(0));
}
