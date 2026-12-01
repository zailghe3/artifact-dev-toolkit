import { diagnosticCatalogueSource } from "@/lib/diagnostic-catalogue-source";
import type { ArtifactOperationCategory } from "./artifact-operation.ts";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ArtifactCatalogueService, CatalogueCacheUnavailableError, type ArtifactCatalogueResult, type CatalogueCacheBinding, type ObservedCatalogueHead } from "@/lib/artifact-catalogue";
import { ArtifactRepositoryConfigurationError, createArtifactRepository, GitHubArtifactRepository, getArtifactRepositoryBackend, type ArtifactRepository, type Artifact, type CreateArtifactInput, type UpdateArtifactInput, type DeleteArtifactInput } from "@/lib/artifact-repository";
import type { RepositoryAccessContext } from "@/lib/repository-authorization";
import { completeWriteWithInvalidation } from "@/lib/artifact-cache-invalidation";
import { localArtifactDetail } from "@/lib/catalogue-presentation";
import { collectTagSuggestions } from "@/lib/tag-suggestions";
import { DEFAULT_ARTIFACT_BRANCH, DEFAULT_ARTIFACT_ROOT } from "@/lib/artifact-contract";
export { completeWriteWithInvalidation } from "@/lib/artifact-cache-invalidation";

export type { Artifact, ArtifactCatalogueResult };
export { slugify } from "@/lib/artifact-repository";

let testCache: CatalogueCacheBinding | undefined;
export function setTestCatalogueCache(cache: CatalogueCacheBinding | undefined) { testCache = cache; }

function getRepository(access: RepositoryAccessContext) { return createArtifactRepository(access); }

function catalogueFetch(fetchImpl = fetch): typeof fetch {
  return (input, init) => fetchImpl(input, typeof input === "string" && input.includes("/git/ref/heads/")
    ? { ...init, cache: "no-store" } : init);
}

function configuredCatalogueBranch() {
  return process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? DEFAULT_ARTIFACT_BRANCH;
}

function getCatalogueRepository(access: RepositoryAccessContext, branch: string) {
  if (getArtifactRepositoryBackend() === "file") return getRepository(access);
  const owner = process.env.GITHUB_ARTIFACT_REPOSITORY_OWNER;
  const repository = process.env.GITHUB_ARTIFACT_REPOSITORY_NAME;
  if (!owner || !repository || !branch) throw new ArtifactRepositoryConfigurationError("GitHub artifact repository configuration is incomplete.");
  if (access.owner.toLowerCase() !== owner.toLowerCase() || access.repo.toLowerCase() !== repository.toLowerCase() ||
    !Number.isSafeInteger(access.repositoryId)) throw new ArtifactRepositoryConfigurationError("Repository access context does not match configuration.");
  return new GitHubArtifactRepository({ owner: access.owner, repo: access.repo, branch, rootPath: DEFAULT_ARTIFACT_ROOT,
    credentialProvider: access.installationCredentialProvider, fetch: catalogueFetch() });
}

async function getCache() {
  if (testCache) return testCache;
  const { env } = await getCloudflareContext({ async: true });
  const cache = (env as CloudflareEnv & { ARTIFACT_CATALOGUE_CACHE?: CatalogueCacheBinding }).ARTIFACT_CATALOGUE_CACHE;
  if (!cache) throw new CatalogueCacheUnavailableError();
  return cache;
}
export async function inspectCatalogueCacheBinding(): Promise<"configured" | "missing" | "invalid"> {
  if (testCache) return "configured";
  try {
    const context = await getCloudflareContext({ async: true });
    if (!context || typeof context !== "object" || !("env" in context) || !context.env || typeof context.env !== "object") return "invalid";
    return (context.env as CloudflareEnv & { ARTIFACT_CATALOGUE_CACHE?: unknown }).ARTIFACT_CATALOGUE_CACHE ? "configured" : "missing";
  } catch { return "invalid"; }
}
async function getService(access: RepositoryAccessContext, diagnosticRefresh = false) {
  const branch = configuredCatalogueBranch();
  const repository = getCatalogueRepository(access, branch);
  const root = DEFAULT_ARTIFACT_ROOT;
  const diagnosticSource = diagnosticRefresh ? diagnosticCatalogueSource(access, branch, AbortSignal.timeout(8_000)) : undefined;
  return new ArtifactCatalogueService({ repository, diagnosticSource, cache: await getCache(), identity: { repositoryId: access.repositoryId, owner: access.owner, repository: access.repo, branch, root } });
}

export async function getArtifactCatalogue(access: RepositoryAccessContext): Promise<ArtifactCatalogueResult> {
  if (getArtifactRepositoryBackend() === "file") { const artifacts = await getRepository(access).list(); return { artifacts, revision: "local", refreshedAt: new Date().toISOString(), cacheState: "refreshed", cacheEnabled: false }; }
  return { ...await (await getService(access)).list(), cacheEnabled: true };
}
export async function refreshArtifactCatalogue(access: RepositoryAccessContext, full = false) { if (getArtifactRepositoryBackend() === "file") return undefined; return (await getService(access)).list({ force: true, full, manual: true }); }
export async function refreshObservedArtifactCatalogue(access: RepositoryAccessContext, observedHead: ObservedCatalogueHead) {
  return (await getService(access, true)).list({ observedHead });
}
export async function inspectArtifactCatalogueCache(access: RepositoryAccessContext, revision?: string) { if (getArtifactRepositoryBackend() === "file") return { configured: false as const, state: "missing" as const }; try { return await (await getService(access)).inspect(revision); } catch (error) { if (error instanceof CatalogueCacheUnavailableError) return { configured: false as const, state: "unavailable" as const, reason: "cache_binding_missing" }; throw error; } }
export async function getArtifactRepositoryDiagnostics(access: RepositoryAccessContext, revision?: string, signal?: AbortSignal) { const repository = createArtifactRepository(access, { signal }); if (!repository.diagnoseCatalogue) return undefined; return repository.diagnoseCatalogue(revision); }
export async function getArtifactBaseRevision(access: RepositoryAccessContext) {
  return getCatalogueRepository(access, configuredCatalogueBranch()).getBaseRevision();
}
export async function getArtifacts(access: RepositoryAccessContext): Promise<Artifact[]> { return (await getArtifactCatalogue(access)).artifacts; }
export async function getArtifactsForRepositoryContext(access:RepositoryAccessContext,context:{repositoryId:number;owner:string;repository:string;branch:string;root:string},dependencies:{cache?:CatalogueCacheBinding;fetch?:typeof fetch}={}){if(access.repositoryId!==context.repositoryId||access.owner.toLowerCase()!==context.owner.toLowerCase()||access.repo.toLowerCase()!==context.repository.toLowerCase())throw new Error("tool_repository_context_mismatch");const repository=new GitHubArtifactRepository({owner:context.owner,repo:context.repository,branch:context.branch,rootPath:DEFAULT_ARTIFACT_ROOT,credentialProvider:access.installationCredentialProvider,fetch:catalogueFetch(dependencies.fetch)}),cache=dependencies.cache??await getCache(),service=new ArtifactCatalogueService({repository,cache,identity:{repositoryId:context.repositoryId,owner:context.owner,repository:context.repository,branch:context.branch,root:context.root}});return (await service.list()).artifacts;}
export async function getTagSuggestions(access: RepositoryAccessContext) { return collectTagSuggestions(await getArtifacts(access)); }
export async function getArtifact(access: RepositoryAccessContext, id: string) { return getArtifactRepositoryBackend() === "file" ? getRepository(access).findById(id) : (await getService(access)).findByIdWithRevision(id).then((value) => value?.artifact); }
export async function getArtifactWithRevision(access: RepositoryAccessContext, id: string) {
  if (getArtifactRepositoryBackend() === "file") { const artifact = await getRepository(access).findById(id); return artifact ? localArtifactDetail(artifact, new Date().toISOString()) : undefined; }
  return (await getService(access)).findByIdWithRevision(id);
}
async function invalidate(access: RepositoryAccessContext, operationId: string) {
  if (getArtifactRepositoryBackend() !== "github") return;
  await (await getService(access)).invalidate(operationId);
}

async function writeArtifact<T>(access: RepositoryAccessContext, operation: ArtifactOperationCategory, write: (repository: ArtifactRepository) => Promise<T>): Promise<T> {
  const operationId = crypto.randomUUID();
  const repository = createArtifactRepository(access, { operationId });
  return completeWriteWithInvalidation(() => write(repository), () => invalidate(access, operationId), { ...access, operationId, operation });
}
export async function createVariation(access: RepositoryAccessContext, source: Artifact, body: string, actorLogin: string, title?: string) { return writeArtifact(access, "variation_create", repository => repository.createVariation({ source, body, title, actorLogin })); }
export async function createArtifact(access: RepositoryAccessContext, input: CreateArtifactInput) { return writeArtifact(access, "artifact_create", repository => repository.create(input)); }
export async function updateArtifact(access: RepositoryAccessContext, input: UpdateArtifactInput) { return writeArtifact(access, "artifact_edit", repository => repository.update(input)); }
export async function deleteArtifact(access: RepositoryAccessContext, input: DeleteArtifactInput) { return writeArtifact(access, "artifact_delete", repository => repository.delete(input)); }
