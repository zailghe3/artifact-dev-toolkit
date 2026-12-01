import { z } from "zod";
import type { ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { artifactFrontMatterSchema, validateUniqueArtifactIds } from "./artifact-contract.ts";
import { classifyArtifactPath } from "./repository-layout.ts";
import { artifactReadDiagnostic, ArtifactRepositoryUnavailableError, type Artifact, type ArtifactRepository, type ArtifactWithRevision } from "./artifact-repository.ts";
import { AutomaticCatalogueBudgetExceeded, type CatalogueEntry, type DiagnosticCatalogueSource } from "./diagnostic-catalogue-source.ts";

export const DEFAULT_CATALOGUE_FRESHNESS_SECONDS = 300;
export const MIN_CATALOGUE_FRESHNESS_SECONDS = 30;
export const MAX_CATALOGUE_FRESHNESS_SECONDS = 3600;
const schemaVersion = 2;
const maxChunkBytes = 1_500_000;
// Diagnostics also reads access, Runtime and Runner evidence within the Free Worker budget.
const automaticRefreshChangedArtifactLimit = 8;
const diagnosticCacheChunkLimit = 2;

export interface CatalogueCacheBinding { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void>; delete(key: string): Promise<void>; }
export type CatalogueIdentity = { repositoryId: number; owner: string; repository: string; branch: string; root: string };
export type CatalogueCacheState = "fresh" | "refreshed" | "stale" | "degraded";
export type ArtifactCatalogueResult = { artifacts: Artifact[]; revision: string; refreshedAt: string; cacheState: CatalogueCacheState; staleReason?: "repository_unavailable" | "rate_limited"; staleDiagnostic?: ExecutionFailureEvidence; cacheDiagnostic?: ExecutionFailureEvidence; cacheEnabled?: boolean };
export type CatalogueCacheDiagnostic = { configured: true; state: "fresh" | "stale" | "missing" | "degraded" | "corrupt"; integrity?: "verified" | "inspection_limited"; revision?: string; refreshedAt?: string; ageSeconds?: number; artifactCount?: number; currentRevisionMatches?: boolean | "unknown"; reason?: string; cacheDiagnostic?: ExecutionFailureEvidence };
export class CatalogueCacheUnavailableError extends Error { constructor() { super("The catalogue KV binding is unavailable."); } }
export class CatalogueSnapshotCorruptError extends Error { constructor() { super("The catalogue snapshot is corrupt."); } }
export type ResolvedCatalogue = ArtifactCatalogueResult & { fileShas: Record<string, string> };
export type ArtifactCatalogueDetail = ArtifactWithRevision & { catalogue: Omit<ArtifactCatalogueResult, "artifacts"> & { cacheEnabled: true } };
type CataloguePublicationResult = { state: "published" | "competing_publication" | "busy" } | { state: "aborted"; reason: "generation_changed" | "revision_changed"; diagnostic: ExecutionFailureEvidence } | { state: "degraded"; reason: "cache_unavailable"; diagnostic: ExecutionFailureEvidence };
type StoredArtifact = CatalogueEntry;
type Snapshot = { revision: string; refreshedAt: string; entries: StoredArtifact[] };
type SnapshotRead = {
  snapshot?: Snapshot; metadata?: Pick<Snapshot, "revision" | "refreshedAt">; inspectionLimited?: boolean;
  generation?: string; publicationId?: string; rawPointer?: string; failed: boolean; corrupt?: boolean;
  diagnostic?: ExecutionFailureEvidence;
};
export type ObservedCatalogueHead = { revision: string; readStartedAt: number };
type RefreshOptions = { force?: boolean; full?: boolean; manual?: boolean; observedHead?: never } |
  { observedHead: ObservedCatalogueHead; force?: never; full?: never; manual?: never };
type Flight = { level: number; promise: Promise<ResolvedCatalogue> };

const shaSchema = z.string().regex(/^[a-f0-9]{7,64}$/i);
const artifactSchema = artifactFrontMatterSchema.extend({ body: z.string(), excerpt: z.string(), path: z.string(), layout: z.literal("canonical").optional() });
const pointerSchema = z.object({ schemaVersion: z.literal(schemaVersion), repositoryId: z.number().int().positive(), owner: z.string(), repository: z.string(), branch: z.string(), root: z.string(), revision: shaSchema, refreshedAt: z.string().datetime(), generation: z.string().optional(), publicationId: z.string().optional(), chunks: z.array(z.string().min(1)).min(1) });
const chunkSchema = z.object({ schemaVersion: z.literal(schemaVersion), repositoryId: z.number().int().positive(), owner: z.string(), repository: z.string(), branch: z.string(), root: z.string(), revision: shaSchema, index: z.number().int().nonnegative(), entries: z.array(z.object({ artifact: artifactSchema, fileSha: shaSchema })) });
const generationSchema = z.object({ schemaVersion: z.literal(schemaVersion), generation: z.string().min(1) });
// Isolate-local publication claims contain no promises or request-bound I/O.
const publications = new Set<string>();
const localGenerations = new Map<string, number>();
const invalidatedScopes = new Set<string>();

export function catalogueFreshnessSeconds(value = process.env.ARTIFACT_CATALOGUE_FRESHNESS_SECONDS) { if (!value) return DEFAULT_CATALOGUE_FRESHNESS_SECONDS; const parsed = Number(value); return Number.isSafeInteger(parsed) ? Math.min(MAX_CATALOGUE_FRESHNESS_SECONDS, Math.max(MIN_CATALOGUE_FRESHNESS_SECONDS, parsed)) : DEFAULT_CATALOGUE_FRESHNESS_SECONDS; }
function scope(identity: CatalogueIdentity) { return `catalogue:v${schemaVersion}:repository:${identity.repositoryId}:${encodeURIComponent(identity.owner.toLowerCase())}:${encodeURIComponent(identity.repository.toLowerCase())}:${encodeURIComponent(identity.branch)}:${encodeURIComponent(identity.root)}`; }
function pointerKey(identity: CatalogueIdentity) { return `${scope(identity)}:current`; }
function generationKey(identity: CatalogueIdentity) { return `${scope(identity)}:generation`; }
function requestLevel(options: RefreshOptions) { return options.full ? 2 : options.force ? 1 : 0; }
function safeLog(logger: Pick<Console, "info" | "error">, level: "info" | "error", event: string, identity: CatalogueIdentity, fields: Record<string, unknown> = {}) { logger[level](JSON.stringify({ event, repositoryId: identity.repositoryId, owner: identity.owner, repository: identity.repository, ...fields })); }
function cacheFailure(cause: ExecutionFailureEvidence["cause"]): ExecutionFailureEvidence {
  return { component: "worker", cause };
}
function withSecondaryCause(primary: ExecutionFailureEvidence, secondaryCause?: ExecutionFailureEvidence["cause"]) {
  return secondaryCause ? { ...primary, secondaryCause: primary.secondaryCause ?? secondaryCause } : primary;
}
function randomGeneration() { return `${Date.now().toString(36)}-${crypto.randomUUID()}`; }

export class ArtifactCatalogueService {
  // Each service is constructed for one authorised request.
  private ordinaryFlight?: Flight;
  private readonly diagnosticFlights = new Map<string, Promise<ResolvedCatalogue>>();
  private readonly options: { repository: ArtifactRepository; diagnosticSource?: DiagnosticCatalogueSource; cache: CatalogueCacheBinding; identity: CatalogueIdentity; now?: () => Date; freshnessSeconds?: number; logger?: Pick<Console, "info" | "error"> };
  constructor(options: { repository: ArtifactRepository; diagnosticSource?: DiagnosticCatalogueSource; cache: CatalogueCacheBinding; identity: CatalogueIdentity; now?: () => Date; freshnessSeconds?: number; logger?: Pick<Console, "info" | "error"> }) { this.options = options; }

  async list(options: RefreshOptions = {}): Promise<ArtifactCatalogueResult> { const result = await this.resolve(options); return { artifacts: result.artifacts, revision: result.revision, refreshedAt: result.refreshedAt, cacheState: result.cacheState, ...(result.cacheDiagnostic ? { cacheDiagnostic: result.cacheDiagnostic } : {}), ...(result.staleReason ? { staleReason: result.staleReason, staleDiagnostic: result.staleDiagnostic } : {}) }; }
  async findByIdWithRevision(id: string): Promise<ArtifactCatalogueDetail | undefined> { const result = await this.resolve(); const artifact = result.artifacts.find(candidate => candidate.id === id); const currentFileSha = result.fileShas[id]; return artifact && currentFileSha ? { artifact, currentFileSha, catalogue: { revision: result.revision, refreshedAt: result.refreshedAt, cacheState: result.cacheState, ...(result.cacheDiagnostic ? { cacheDiagnostic: result.cacheDiagnostic } : {}), ...(result.staleReason ? { staleReason: result.staleReason, staleDiagnostic: result.staleDiagnostic } : {}), cacheEnabled: true } } : undefined; }

  /** Read-only DATA-003 inspection. It deliberately returns no keys or cached entries. */
  async inspect(currentRevision?: string): Promise<CatalogueCacheDiagnostic> {
    const key = scope(this.options.identity);
    const generation = await this.readGeneration();
    const cached = await this.readSnapshot(diagnosticCacheChunkLimit);
    const metadata = cached.metadata;
    const currentGeneration = !generation.failed && !invalidatedScopes.has(key) && cached.generation === generation.value;
    const ageSeconds = metadata && Math.max(0, Math.floor(((this.options.now ?? (() => new Date()))().getTime() - Date.parse(metadata.refreshedAt)) / 1000));
    const matches: boolean | "unknown" = metadata && currentRevision ? currentRevision === metadata.revision : "unknown";
    const evidence = { configured: true as const, ...(currentGeneration && metadata && {
      ...metadata, ageSeconds, currentRevisionMatches: matches,
    }) };
    if (generation.failed || cached.failed) return { ...evidence, state: "degraded", reason: "cache_read_unavailable", cacheDiagnostic: generation.diagnostic ?? cached.diagnostic };
    if (cached.corrupt) return { ...evidence, state: "corrupt", reason: "invalid_cache_snapshot", cacheDiagnostic: cached.diagnostic };
    if (!metadata || ageSeconds === undefined) return { ...evidence, state: "missing" };
    if (!currentGeneration) return { ...evidence, state: "corrupt", reason: invalidatedScopes.has(key) ? "locally_invalidated" : "generation_mismatch" };
    const fresh = ageSeconds < (this.options.freshnessSeconds ?? catalogueFreshnessSeconds()) && matches !== false;
    return { ...evidence, state: fresh ? "fresh" : "stale", ...(cached.snapshot
        ? { integrity: "verified", artifactCount: cached.snapshot.entries.length } : { integrity: "inspection_limited" }),
      ...(!fresh ? { reason: matches === false ? "revision_mismatch" : "age" } : {}) };
  }

  async invalidate(operationId?: string): Promise<boolean> {
    const key = scope(this.options.identity); localGenerations.set(key, (localGenerations.get(key) ?? 0) + 1); invalidatedScopes.add(key);
    let cause = "catalogue_cleanup_generation_write_failed";
    try {
      await this.options.cache.put(generationKey(this.options.identity), JSON.stringify({ schemaVersion, generation: randomGeneration() }));
      cause = "catalogue_cleanup_pointer_delete_failed";
      await this.options.cache.delete(pointerKey(this.options.identity));
      safeLog(this.logger, "info", "artifact_catalogue_invalidated", this.options.identity, {operationId});
      return true;
    } catch {
      safeLog(this.logger, "error", "artifact_catalogue_cache_invalidation_failure", this.options.identity, { category: "cache_unavailable", cause, ...(operationId ? {operationId, mutation: "committed"} : {}) });
      return false;
    }
  }

  private get logger() { return this.options.logger ?? console; }
  private resolve(options: RefreshOptions = {}): Promise<ResolvedCatalogue> {
    if (options.observedHead) {
      const { revision } = options.observedHead;
      const existing = this.diagnosticFlights.get(revision);
      if (existing) return existing;
      const pending = this.load(options).finally(() => this.diagnosticFlights.delete(revision));
      this.diagnosticFlights.set(revision, pending);
      return pending;
    }
    const level = requestLevel(options);
    const existing = this.ordinaryFlight;
    if (existing && existing.level >= level) return existing.promise;
    const work = existing ? existing.promise.catch(() => undefined).then(() => this.load(options)) : this.load(options);
    const pending = work.finally(() => {
      if (this.ordinaryFlight?.promise === pending) this.ordinaryFlight = undefined;
    });
    this.ordinaryFlight = { level, promise: pending };
    return pending;
  }

  private async load(options: RefreshOptions): Promise<ResolvedCatalogue> {
    const started = Date.now(); const now = (this.options.now ?? (() => new Date()))(); const key = scope(this.options.identity); const localGeneration = localGenerations.get(key) ?? 0;
    const generation = await this.readGeneration(); const cachedRead = await this.readSnapshot(options.observedHead ? diagnosticCacheChunkLimit : undefined);
    if (cachedRead.inspectionLimited) throw new AutomaticCatalogueBudgetExceeded();
    const generationMatches = cachedRead.generation === generation.value; const cached = invalidatedScopes.has(key) || !generationMatches || options.observedHead && generation.failed ? undefined : cachedRead.snapshot; let diagnostic = generation.diagnostic ?? (cachedRead.failed ? cachedRead.diagnostic : undefined);
    if (options.manual) safeLog(this.logger, "info", "artifact_catalogue_manual_refresh", this.options.identity, { full: Boolean(options.full) });
    if (cached && !options.force && (!options.observedHead?.revision || cached.revision === options.observedHead?.revision) && !diagnostic && now.getTime() - Date.parse(cached.refreshedAt) < (this.options.freshnessSeconds ?? catalogueFreshnessSeconds()) * 1000) { safeLog(this.logger, "info", "artifact_catalogue_cache_hit", this.options.identity, { revision: cached.revision.slice(0, 12), count: cached.entries.length }); return this.result(cached, "fresh"); }
    if (!cached) safeLog(this.logger, "info", "artifact_catalogue_cache_miss", this.options.identity, { category: diagnostic ? "cache_unavailable" : "not_found" });
    const observedHead = options.observedHead;
    const diagnosticSource = observedHead ? this.options.diagnosticSource : undefined;
    if (observedHead && !diagnosticSource) throw new Error("Diagnostic catalogue source is required.");
    const readRevision = () => (diagnosticSource ?? this.options.repository).getBaseRevision();
    try {
      // A catalogue published during this observation may have a newer head. Re-read the branch in that case.
      const revision = observedHead && (!cached || Date.parse(cached.refreshedAt) < observedHead.readStartedAt)
        ? observedHead.revision : await readRevision();
      let snapshot: Snapshot;
      if (cached && !options.full && revision === cached.revision) { snapshot = { ...cached, refreshedAt: now.toISOString() }; safeLog(this.logger, "info", "artifact_catalogue_revision_unchanged", this.options.identity, { revision: revision.slice(0, 12), count: cached.entries.length }); }
      else {
        const loaded = diagnosticSource
          ? await diagnosticSource.loadCatalogue(revision, cached?.entries ?? [], automaticRefreshChangedArtifactLimit)
          : await this.options.repository.loadCatalogue(revision);
        snapshot = { revision: loaded.revision, refreshedAt: now.toISOString(),
          entries: loaded.artifacts.map(artifact => ({ artifact, fileSha: loaded.fileShas[artifact.id] })) };
        this.validateSnapshot(snapshot);
      }
      const publication = await this.publish(snapshot, generation.value, localGeneration, readRevision,
        observedHead ? diagnosticCacheChunkLimit : undefined, cached ? cachedRead.rawPointer : undefined);
      if (publication.state === "degraded" || publication.state === "aborted") {
        diagnostic = withSecondaryCause(publication.diagnostic, diagnostic?.cause);
      }
      safeLog(this.logger, "info", "artifact_catalogue_refresh_succeeded", this.options.identity, { revision: revision.slice(0, 12), count: snapshot.entries.length, durationMs: Date.now() - started, cache: diagnostic ? "degraded" : publication.state });
      return { ...this.result(snapshot, diagnostic || publication.state === "busy" ? "degraded" : "refreshed"), ...(diagnostic ? { cacheDiagnostic: diagnostic } : {}) };
    } catch (error) {
      if (error instanceof AutomaticCatalogueBudgetExceeded) throw error;
      const temporary = error instanceof ArtifactRepositoryUnavailableError; safeLog(this.logger, "error", "artifact_catalogue_refresh_failure", this.options.identity, { category: temporary ? "temporary_unavailable" : "non_retryable", durationMs: Date.now() - started });
      if (cached && temporary) { const staleReason = error.status === 429 ? "rate_limited" : "repository_unavailable"; safeLog(this.logger, "info", "artifact_catalogue_stale_fallback", this.options.identity, { revision: cached.revision.slice(0, 12), count: cached.entries.length, category: staleReason }); return { ...this.result(cached, "stale"), staleReason, staleDiagnostic: artifactReadDiagnostic(error) }; }
      throw error;
    }
  }

  private result(snapshot: Snapshot, cacheState: CatalogueCacheState): ResolvedCatalogue { return { artifacts: snapshot.entries.map(entry => entry.artifact), fileShas: Object.fromEntries(snapshot.entries.map(entry => [entry.artifact.id, entry.fileSha])), revision: snapshot.revision, refreshedAt: snapshot.refreshedAt, cacheState }; }
  private validateSnapshot(snapshot: Snapshot) {
    shaSchema.parse(snapshot.revision);
    const paths = new Set<string>();
    for (const entry of snapshot.entries) {
      const parsed = artifactSchema.parse(entry.artifact);
      shaSchema.parse(entry.fileSha);
      const layout = classifyArtifactPath(parsed.path, this.options.identity.root);
      if (!layout || !parsed.path.replace(/\\/g, "/").endsWith(".md") || paths.has(parsed.path)) {
        throw new Error("Invalid cached artifact path.");
      }
      if (parsed.layout && parsed.layout !== layout) throw new Error("Cached artifact layout contradicts its path.");
      paths.add(parsed.path);
    }
    validateUniqueArtifactIds(snapshot.entries.map(entry => entry.artifact));
  }
  private async readGeneration(): Promise<{ value?: string; failed: boolean; diagnostic?: ExecutionFailureEvidence }> {
    let raw: string | null;
    try { raw = await this.options.cache.get(generationKey(this.options.identity)); }
    catch {
      safeLog(this.logger, "error", "artifact_catalogue_cache_read_failure", this.options.identity, { category: "generation_read" });
      return { failed: true, diagnostic: cacheFailure("catalogue_generation_read_failed") };
    }
    if (!raw) return { failed: false };
    try { return { value: generationSchema.parse(JSON.parse(raw)).generation, failed: false }; }
    catch {
      safeLog(this.logger, "error", "artifact_catalogue_cache_corruption", this.options.identity, { category: "invalid_generation" });
      return { failed: true, diagnostic: cacheFailure("catalogue_generation_invalid") };
    }
  }
  private parsePointer(raw: string) {
    const pointer = pointerSchema.parse(JSON.parse(raw));
    const id = this.options.identity;
    if (pointer.repositoryId !== id.repositoryId || pointer.owner.toLowerCase() !== id.owner.toLowerCase() ||
      pointer.repository.toLowerCase() !== id.repository.toLowerCase() || pointer.branch !== id.branch ||
      pointer.root !== id.root) throw new Error("Catalogue pointer identity mismatch.");
    const prefix = `${scope(id)}:snapshot:${pointer.revision}:chunk:`;
    if (pointer.chunks.some((chunk, index) => chunk !== prefix + index)) throw new Error("Invalid catalogue chunk address.");
    return pointer;
  }

  private newerPublication(raw: string | null, snapshot: Snapshot, publicationId: string, generation?: string) {
    if (!raw) return undefined;
    let pointer;
    try { pointer = this.parsePointer(raw); } catch { return undefined; }
    if (pointer.publicationId !== publicationId && (!generation || pointer.generation === generation) &&
      Date.parse(pointer.refreshedAt) > Date.parse(snapshot.refreshedAt)) return pointer;
  }

  private async readSnapshot(maxChunks?: number): Promise<SnapshotRead> {
    let raw: string | null; try { raw = await this.options.cache.get(pointerKey(this.options.identity)); } catch { safeLog(this.logger, "error", "artifact_catalogue_cache_read_failure", this.options.identity, { category: "pointer_read" }); return { failed: true, diagnostic: cacheFailure("catalogue_pointer_read_failed") }; }
    if (!raw) return { failed: false };
    let evidence: Omit<SnapshotRead, "failed"> = {};
    try {
      const pointer = this.parsePointer(raw); const id = this.options.identity;
      const metadata = { revision: pointer.revision, refreshedAt: pointer.refreshedAt };
      evidence = { metadata, generation: pointer.generation, publicationId: pointer.publicationId, rawPointer: raw };
      if (maxChunks !== undefined && pointer.chunks.length > maxChunks) {
        return { ...evidence, inspectionLimited: true, failed: false };
      }
      const chunks = await Promise.all(pointer.chunks.map(async (chunkKey, index) => { let value: string | null; try { value = await this.options.cache.get(chunkKey); } catch { throw new CatalogueChunkReadError(); } if (!value) throw new Error("missing chunk"); const chunk = chunkSchema.parse(JSON.parse(value)); if (chunk.repositoryId !== id.repositoryId || chunk.owner.toLowerCase() !== id.owner.toLowerCase() || chunk.repository.toLowerCase() !== id.repository.toLowerCase() || chunk.branch !== id.branch || chunk.root !== id.root || chunk.revision !== pointer.revision || chunk.index !== index) throw new Error("chunk mismatch"); return chunk.entries; }));
      const snapshot = { ...metadata, entries: chunks.flat() };
      this.validateSnapshot(snapshot);
      return { ...evidence, snapshot, failed: false };
    } catch (error) {
      if (error instanceof CatalogueChunkReadError) {
        safeLog(this.logger, "error", "artifact_catalogue_cache_read_failure", this.options.identity, { category: "chunk_read" });
        return { ...evidence, failed: true, diagnostic: cacheFailure("catalogue_chunk_read_failed") };
      }
      safeLog(this.logger, "error", "artifact_catalogue_cache_corruption", this.options.identity, { category: "invalid_entry" });
      return { ...evidence, failed: false, corrupt: true, diagnostic: cacheFailure("catalogue_snapshot_invalid") };
    }
  }
  private async publish(snapshot: Snapshot, startingGeneration: string | undefined,
    startingLocalGeneration: number, readRevision: () => Promise<string>, maxChunks?: number,
    priorPointer?: string): Promise<CataloguePublicationResult> {
    const key = scope(this.options.identity);
    if (publications.has(key)) return { state: "busy" };
    publications.add(key);
    try {
      return await this.publishSnapshot(snapshot, startingGeneration, startingLocalGeneration, readRevision, maxChunks, priorPointer);
    } finally {
      publications.delete(key);
    }
  }

  private async publishSnapshot(snapshot: Snapshot, startingGeneration: string | undefined,
    startingLocalGeneration: number, readRevision: () => Promise<string>, maxChunks?: number,
    priorPointer?: string): Promise<CataloguePublicationResult> {
    const groups: StoredArtifact[][] = [[]];
    const encoder = new TextEncoder();
    let bytes = 2;
    for (const entry of snapshot.entries) {
      const size = encoder.encode(JSON.stringify(entry)).byteLength;
      if (groups.at(-1)!.length && bytes + size + 1 > maxChunkBytes) {
        if (maxChunks !== undefined && groups.length >= maxChunks) throw new AutomaticCatalogueBudgetExceeded();
        groups.push([]);
        bytes = 2;
      }
      const group = groups.at(-1)!;
      bytes += size + (group.length ? 1 : 0);
      group.push(entry);
    }
    const base = `${scope(this.options.identity)}:snapshot:${snapshot.revision}`; const keys = groups.map((_, index) => `${base}:chunk:${index}`); const publicationId = crypto.randomUUID();
    try { await Promise.all(groups.map((entries, index) => this.options.cache.put(keys[index], JSON.stringify({ schemaVersion, ...this.options.identity, revision: snapshot.revision, index, entries })))); }
    catch { return this.recoverCachePublication(snapshot, startingGeneration, publicationId, false, maxChunks); }
    const preVerification = await this.verifyBaseRevision(snapshot, readRevision);
    if (preVerification) return preVerification;
    const key = scope(this.options.identity);
    const generationChanged = () => (localGenerations.get(key) ?? 0) !== startingLocalGeneration;
    const aborted = { state: "aborted", reason: "generation_changed", diagnostic: cacheFailure("catalogue_generation_changed") } as const;
    const currentGeneration = await this.readGeneration();
    if (currentGeneration.failed) return { state: "degraded", reason: "cache_unavailable", diagnostic: currentGeneration.diagnostic ?? cacheFailure("catalogue_generation_read_failed") };
    if (currentGeneration.value !== startingGeneration || generationChanged()) return aborted;
    const currentPointerKey = pointerKey(this.options.identity);
    let currentPointer;
    try {
      currentPointer = await this.options.cache.get(currentPointerKey);
    } catch {
      return { state: "degraded", reason: "cache_unavailable", diagnostic: cacheFailure("catalogue_pointer_read_failed") };
    }
    if (generationChanged()) return aborted;
    const newer = this.newerPublication(currentPointer, snapshot, publicationId, startingGeneration);
    if (newer) return newer.revision === snapshot.revision
      ? { state: "competing_publication" }
      : { state: "aborted", reason: "revision_changed", diagnostic: cacheFailure("catalogue_revision_changed") };
    const discardPublication = async () => {
      if (priorPointer && priorPointer === currentPointer && !generationChanged()) {
        try {
          const visible = await this.options.cache.get(currentPointerKey);
          const generation = await this.readGeneration();
          if (visible && this.parsePointer(visible).publicationId === publicationId &&
            !generation.failed && generation.value === startingGeneration && !generationChanged()) {
            await this.options.cache.put(currentPointerKey, priorPointer);
            if (!generationChanged()) return;
          }
        } catch {
          // If restoring the verified pointer fails, fence off the unverified write.
        }
      }
      return this.cleanupUnverifiedPublication(snapshot, publicationId);
    };
    try {
      await this.options.cache.put(currentPointerKey, JSON.stringify({ schemaVersion, ...this.options.identity,
        refreshedAt: snapshot.refreshedAt, revision: snapshot.revision, generation: startingGeneration, publicationId, chunks: keys }));
    } catch {
      return this.recoverCachePublication(snapshot, startingGeneration, publicationId, true, maxChunks, discardPublication);
    }
    const postVerification = await this.verifyBaseRevision(snapshot, readRevision, discardPublication);
    if (postVerification) return postVerification;
    const confirmedGeneration = await this.readGeneration();
    if (confirmedGeneration.failed || confirmedGeneration.value !== startingGeneration || generationChanged()) {
      const secondary = await this.cleanupUnverifiedPublication(snapshot, publicationId);
      return { ...aborted, diagnostic: withSecondaryCause(confirmedGeneration.diagnostic ?? aborted.diagnostic, secondary) };
    }
    invalidatedScopes.delete(key);
    return { state: "published" };
  }
  private async verifyBaseRevision(snapshot: Snapshot, readRevision: () => Promise<string>,
    discardPublication?: () => Promise<ExecutionFailureEvidence["cause"] | undefined>): Promise<CataloguePublicationResult | undefined> {
    let revision: string;
    try { revision = await readRevision(); }
    catch (error) {
      const secondary = await discardPublication?.();
      if (error instanceof ArtifactRepositoryUnavailableError) {
        safeLog(this.logger, "error", "artifact_catalogue_publish_aborted", this.options.identity,
          { category: "repository_unavailable", revision: snapshot.revision.slice(0, 12) });
        const diagnostic = artifactReadDiagnostic(error) ?? cacheFailure("catalogue_revision_verification_failed");
        return { state: "degraded", reason: "cache_unavailable", diagnostic: withSecondaryCause(diagnostic, secondary) };
      }
      throw error;
    }
    if (revision === snapshot.revision) return undefined;
    const secondary = await discardPublication?.();
    safeLog(this.logger, "error", "artifact_catalogue_publish_aborted", this.options.identity, { category: "revision_changed", revision: snapshot.revision.slice(0, 12) });
    return { state: "aborted", reason: "revision_changed", diagnostic: withSecondaryCause(cacheFailure("catalogue_revision_changed"), secondary) };
  }
  private async recoverCachePublication(snapshot: Snapshot, generation: string | undefined, publicationId: string, pointerAttempted: boolean,
    maxChunks?: number, discardPublication?: () => Promise<ExecutionFailureEvidence["cause"] | undefined>): Promise<CataloguePublicationResult> {
    safeLog(this.logger, "error", "artifact_catalogue_cache_publication_failure", this.options.identity, { category: "cache_unavailable", revision: snapshot.revision.slice(0, 12) }); const competing = await this.readSnapshot(maxChunks).catch(() => undefined);
    if (competing && competing.publicationId !== publicationId && competing.snapshot?.revision === snapshot.revision && competing.generation === generation && Date.parse(competing.snapshot.refreshedAt) >= Date.parse(snapshot.refreshedAt)) return { state: "competing_publication" };
    const secondary = discardPublication ? await discardPublication() : competing?.diagnostic?.cause;
    const diagnostic = cacheFailure(pointerAttempted ? "catalogue_pointer_write_failed" : "catalogue_chunk_write_failed");
    return { state: "degraded", reason: "cache_unavailable", diagnostic: withSecondaryCause(diagnostic, secondary) };
  }
  private async cleanupUnverifiedPublication(snapshot: Snapshot, publicationId: string) {
    let failure: ExecutionFailureEvidence["cause"] | undefined;
    const currentPointerKey = pointerKey(this.options.identity);
    const hasNewerPublication = async () => this.newerPublication(await this.options.cache.get(currentPointerKey), snapshot, publicationId);
    try {
      if (await hasNewerPublication()) return;
    } catch {
      // An unreadable pointer cannot establish that the attempted write was superseded.
    }
    const key = scope(this.options.identity); localGenerations.set(key, (localGenerations.get(key) ?? 0) + 1); invalidatedScopes.add(key);
    try { await this.options.cache.put(generationKey(this.options.identity), JSON.stringify({ schemaVersion, generation: randomGeneration() })); }
    catch { safeLog(this.logger, "error", "artifact_catalogue_verification_cleanup_failure", this.options.identity, { category: "generation_write" }); failure = "catalogue_cleanup_generation_write_failed"; }
    try { if (!(await hasNewerPublication())) await this.options.cache.delete(currentPointerKey); }
    catch { safeLog(this.logger, "error", "artifact_catalogue_verification_cleanup_failure", this.options.identity, { category: "pointer_delete" }); failure ??= "catalogue_cleanup_pointer_delete_failed"; }
    return failure;
  }
}

class CatalogueChunkReadError extends Error {}

export class MemoryCatalogueCache implements CatalogueCacheBinding { readonly values = new Map<string, string>(); reads = 0; async get(key: string) { this.reads++; return this.values.get(key) ?? null; } async put(key: string, value: string) { this.values.set(key, value); } async delete(key: string) { this.values.delete(key); } }
