import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";
import {executionFailureEvidenceSchema,type ExecutionFailureCause} from "../adt-runtime/src/provider-execution.ts";
import { withGitHubDeadline, GitHubRequestTimeoutError, ARTIFACT_VALIDATION_TIMEOUT_MS } from "./github-request.ts";
import { ArtifactOperation } from "./artifact-operation.ts";
import {writeGitHubContents,GitContentWriteError} from "./github-content-write.ts";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ArtifactMarkdownParseError, DEFAULT_ARTIFACT_BRANCH, DEFAULT_ARTIFACT_ROOT, MAX_SERIALIZED_ARTIFACT_BYTES, normalizeArtifactMetadata, parseArtifactMarkdown, serializeArtifactMarkdown, trimSlashes, validateUniqueArtifactIds, type ArtifactMetadata, type ArtifactModel } from "./artifact-contract.ts";
import { MarkdownFrontMatterError } from "./markdown-front-matter.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { InstallationCredentialError, type RepositoryCredential, type RepositoryCredentialCapability } from "./github-app.ts";
import { slugify } from "./artifact-id.ts";
import { canonicalArtifactWritePath, classifyArtifactPath, isArtifactMarkdownCandidate, isSupportedArtifactMutationPath, isSupportedArtifactPath } from "./repository-layout.ts";
export { slugify } from "./artifact-id.ts";

const repositoryDir = process.cwd();
const githubApiBaseUrl = "https://api.github.com";
const githubBlobConcurrency = 4;
const githubMaxAttempts = 3;
const githubMaximumRetryDelayMs = 5_000;
const defaultGitHubArtifactBranch = DEFAULT_ARTIFACT_BRANCH;
const defaultGitHubArtifactRoot = DEFAULT_ARTIFACT_ROOT;

export type Artifact = ArtifactModel;

export type CreateVariationInput = {
  source: Artifact;
  body: string;
  title?: string;
  actorLogin: string;
};

export type CreateArtifactInput = { metadata: ArtifactMetadata; body: string; actorLogin: string };
export type UpdateArtifactInput = { id: string; metadata: ArtifactMetadata; body: string; currentFileSha: string; actorLogin: string };
export type DeleteArtifactInput = { id: string; currentFileSha: string; actorLogin: string };
export type ArtifactDeleteResult = { artifactId: string; path: string; commitSha: string; commitUrl: string; repositoryRevision: string };
export type ArtifactWriteResult = { artifactId: string; path: string; fileSha: string; commitSha: string; commitUrl: string; repositoryRevision?: string };
export type CreateVariationResult = { id: string; path: string; fileSha?: string; commitSha?: string; commitUrl?: string; repositoryRevision?: string };
export type ArtifactWithRevision = { artifact: Artifact; currentFileSha: string };
export type RepositoryCatalogue = { artifacts: Artifact[]; revision: string; fileShas: Record<string, string> };
export type ArtifactValidationDiagnostic = { path: string; code: "invalid_path" | "unsupported_encoding" | "blob_too_large" | "missing_blob_sha" | "blob_unavailable" | "invalid_front_matter" | "invalid_metadata" | "invalid_body" | "duplicate_id"; message: string };
export type RepositoryValidationReport = { revision: string; validCount: number; invalidCount: number; errors: ArtifactValidationDiagnostic[]; omittedErrorCount: number };

export interface ArtifactRepository {
  list(): Promise<Artifact[]>;
  findById(id: string): Promise<Artifact | undefined>;
  findByIdWithRevision(id: string): Promise<ArtifactWithRevision | undefined>;
  getBaseRevision(): Promise<string>;
  loadCatalogue(revision?: string, maxArtifacts?: number): Promise<RepositoryCatalogue>;
  diagnoseCatalogue?(revision?: string): Promise<RepositoryValidationReport>;
  create(input: CreateArtifactInput): Promise<ArtifactWriteResult>;
  update(input: UpdateArtifactInput): Promise<ArtifactWriteResult>;
  delete(input: DeleteArtifactInput): Promise<ArtifactDeleteResult>;
  createVariation(input: CreateVariationInput): Promise<CreateVariationResult>;
}

type GitHubTreeEntry = {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
  url?: string;
};

type GitHubTreeResponse = {
  tree?: GitHubTreeEntry[];
  truncated?: boolean;
};


type GitHubBlobResponse = {
  content?: string;
  encoding?: string;
  size?: number;
};

export type GitHubArtifactRepositoryConfig = {
  owner: string;
  repo: string;
  credentialProvider: (capability: RepositoryCredentialCapability) => Promise<RepositoryCredential>;
  branch?: string;
  rootPath?: string;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  logger?: Pick<Console, "info" | "error">;
  now?: () => Date;
  randomBytes?: (length: number) => Uint8Array;
  requestTimeoutMs?: number;
  validationTimeoutMs?: number;
  signal?: AbortSignal;
  operationId?: string;
};

async function mapWithConcurrency<T, U>(values: readonly T[], concurrency: number, mapper: (value: T, index: number) => Promise<U>): Promise<U[]> {
  const results = new Array<U>(values.length);
  let nextIndex = 0;
  let failed = false;
  async function worker() {
    while (!failed && nextIndex < values.length) {
      const index = nextIndex++;
      try { results[index] = await mapper(values[index], index); }
      catch (error) { failed = true; throw error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}

// This is a rejection check for recognised formats, not proof that unmatched text is safe.
// Keep disclosure and both Git publication paths on this shared validation boundary.
const secretPatterns = [
  /\b(?:proxy[-_])?authorization["']?\s*[:=]\s*(?:["']\s*)?[^\s"']+/i,
  /\bBearer\s+[A-Za-z0-9._~+\/=\-]+/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i,
  /\b(?:password|pwd|passphrase|client[_-]?secret|accountkey|sharedaccesssignature|aws[_-]?(?:secret[_-]?access[_-]?key|session[_-]?token))["']?\s*[:=]\s*(?:["']\s*)?[^\s"']+/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{35}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/i,
  /\b(?:api[_-]?key|token|secret|password)\b\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{16,}/i,
  /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}_[A-Za-z0-9_]{59,}\b/,
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
];

export function assertNoSecrets(value: string) {
  if (secretPatterns.some((pattern) => pattern.test(value))) {
    throw new ArtifactSecretRejectedError();
  }
}

export function prepareArtifactWrite(metadataInput: ArtifactMetadata, body: string) {
  try {
    const metadata = normalizeArtifactMetadata(metadataInput);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.id)) throw new ArtifactWriteValidationError();
    if (!body.trim()) throw new ArtifactWriteValidationError();
    const markdown = serializeArtifactMarkdown(metadata, body);
    assertNoSecrets(markdown);
    return { metadata, markdown };
  } catch (error) {
    if (error instanceof MarkdownFrontMatterError && error.code === "document_too_large") throw new ArtifactWriteTooLargeError();
    if (error instanceof ArtifactSecretRejectedError || error instanceof ArtifactWriteValidationError || error instanceof ArtifactWriteTooLargeError) throw error;
    throw new ArtifactWriteValidationError();
  }
}

export function validateImmutableArtifactMetadata(stored: Artifact, submitted: ArtifactMetadata) {
  const metadata = normalizeArtifactMetadata(submitted);
  if (metadata.id !== stored.id || metadata.type !== stored.type || metadata.sourceId !== stored.sourceId || String(metadata.createdAt ?? "") !== String(stored.createdAt ?? "")) throw new ArtifactWriteValidationError();
  return metadata;
}

async function walkMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const nested = await Promise.all(
      entries.map((entry) => {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) return walkMarkdownFiles(fullPath);
        if (entry.isFile() && entry.name.endsWith(".md")) return [fullPath];
        return [];
      }),
    );
    return nested.flat();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

type VariationGeneration = { now: () => Date; randomBytes: (length: number) => Uint8Array };

function secureRandomBytes(length: number) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function prepareVariation(source: Artifact, title: string | undefined, generation: VariationGeneration = { now: () => new Date(), randomBytes: secureRandomBytes }) {
  const timestamp = generation.now().toISOString();
  const variationTitle = title?.trim() || `${source.title} Variation`;
  const idBase = slugify(variationTitle) || slugify(`${source.id} variation`);
  if (!idBase) throw new ArtifactWriteValidationError();
  const suffix = Array.from(generation.randomBytes(4), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (!/^[a-f0-9]{8}$/.test(suffix)) throw new ArtifactWriteValidationError();
  const id = `${idBase}-${timestamp.slice(0, 10)}-${timestamp.slice(11, 19).replace(/:/g, "")}-${suffix}`;
  const metadata: ArtifactMetadata = {
    id,
    title: variationTitle,
    description: source.description,
    type: source.type,
    tags: Array.from(new Set([...source.tags, "variation"])),
    aliases: [...source.aliases],
    sourceId: source.id,
    createdAt: timestamp,
  };
  return { id, metadata };
}

export class FileArtifactRepository implements ArtifactRepository {
  private readonly repositoryDir: string;

  constructor(rootDir = repositoryDir) {
    this.repositoryDir = rootDir;
  }

  async list(): Promise<Artifact[]> {
    const files = (await Promise.all(["prompts", "snippets", "templates", "app-ideas"].map((directory) => walkMarkdownFiles(path.join(/* turbopackIgnore: true */ this.repositoryDir, directory))))).flat();
    const artifacts = await Promise.all(
      files.map(async (file) => {
        const raw = await fs.readFile(file, "utf8");
        const displayPath = path.relative(this.repositoryDir, file).split(path.sep).join("/");
        if (!isSupportedArtifactPath(displayPath)) throw new Error(`${displayPath}: unsupported artifact path.`);
        return parseArtifactMarkdown(raw, displayPath, classifyArtifactPath(displayPath));
      }),
    );

    validateUniqueArtifactIds(artifacts);
    return artifacts.sort((a, b) => a.title.localeCompare(b.title));
  }

  async findById(id: string) {
    const artifacts = await this.list();
    return artifacts.find((artifact) => artifact.id === id);
  }

  async findByIdWithRevision(): Promise<ArtifactWithRevision | undefined> {
    throw new ArtifactRepositoryConfigurationError("File-backed artifacts do not expose GitHub revisions.");
  }
  async getBaseRevision(): Promise<string> { throw new ArtifactRepositoryConfigurationError("File-backed artifacts do not expose GitHub revisions."); }
  async loadCatalogue(): Promise<RepositoryCatalogue> { throw new ArtifactRepositoryConfigurationError("File-backed artifacts do not expose GitHub revisions."); }

  async create(): Promise<ArtifactWriteResult> { throw new ArtifactRepositoryConfigurationError("Direct artifact writes require the GitHub repository backend."); }
  async update(): Promise<ArtifactWriteResult> { throw new ArtifactRepositoryConfigurationError("Direct artifact writes require the GitHub repository backend."); }
  async delete(): Promise<ArtifactDeleteResult> { throw new ArtifactRepositoryConfigurationError("Direct artifact deletion requires the GitHub repository backend."); }

  async createVariation({ source, body, title }: CreateVariationInput): Promise<CreateVariationResult> {
    const { id, metadata } = prepareVariation(source, title);
    const { markdown } = prepareArtifactWrite(metadata, body.trim());
    const target = canonicalArtifactWritePath(metadata.type, id);
    if (!target) throw new ArtifactWriteValidationError();
    const filePath = path.join(this.repositoryDir, target);
    if ((await this.list()).some((artifact) => artifact.id === id || artifact.path === target)) throw new ArtifactDuplicateError();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try { await fs.writeFile(filePath, markdown, { encoding: "utf8", flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ArtifactDuplicateError(); throw error; }
    return { id, path: filePath.split(path.sep).join("/") };
  }
}


export type ArtifactRepositoryBackend = "file" | "github";
export class ArtifactRepositoryConfigurationError extends Error {}
export class ArtifactRepositoryUnavailableError extends Error {
  readonly status?: number;
  readonly causeCode?: ExecutionFailureCause;
  constructor(status?: number,causeCode?:ExecutionFailureCause) {
    super("The artifact repository is temporarily unavailable.");this.status=status;this.causeCode=causeCode;
  }
}
export class ArtifactRepositoryAccessError extends Error { constructor() { super("Artifact repository access is denied."); } }
export class ArtifactRepositoryNotFoundError extends Error { constructor() { super("The configured artifact repository was not found."); } }
export class ArtifactBranchNotFoundError extends Error { constructor() { super("The configured artifact repository branch was not found."); } }
export class ArtifactRepositoryContentError extends Error {
 readonly parseCode?: ExecutionFailureCause;
 readonly status?: number;
 constructor(parseCode?: ExecutionFailureCause, status?: number) {
  super("The artifact repository contains invalid content.");
  this.parseCode = parseCode;
  this.status = status;
 }
}
export class AutomaticCatalogueBudgetExceeded extends Error {
  constructor() { super("The catalogue exceeds the automatic refresh budget."); }
}
export class ArtifactWriteValidationError extends Error { constructor() { super("Artifact metadata or content is invalid."); } }
export class ArtifactWriteTooLargeError extends Error { constructor() { super("Artifact exceeds the maximum allowed size."); } }
export class ArtifactSecretRejectedError extends Error { constructor() { super("Artifact content was rejected by the secret safety check."); } }
export class ArtifactDuplicateError extends Error { constructor() { super("An artifact with this ID or path already exists."); } }
export class ArtifactWriteConflictError extends Error { constructor() { super("The artifact changed since it was loaded."); } }
export class ArtifactWritePermissionError extends Error { constructor() { super("The GitHub App does not have artifact write permission."); } }
export class ArtifactWriteAuthenticationError extends Error { constructor() { super("GitHub repository authentication failed."); } }
export class ArtifactNotFoundError extends Error { constructor() { super("Artifact not found."); } }
export class ArtifactMutationUncertainError extends ArtifactRepositoryUnavailableError {
  constructor(status?: number,causeCode?:ExecutionFailureCause) { super(status,causeCode); }
}

export function artifactReadDiagnostic(error:ArtifactRepositoryUnavailableError|ArtifactRepositoryContentError){
 const content=error instanceof ArtifactRepositoryContentError;
 const cause=content?error.parseCode??"response_schema_invalid":error.causeCode??(error.status===undefined?undefined:"http_rejected");
 if(!cause)return;
 return executionFailureEvidenceSchema.safeParse({
  component:"github",
  cause,
  ...(error.status!==undefined?{upstreamStatus:error.status}:{}),
  ...(error instanceof ArtifactMutationUncertainError?{outcome:"unconfirmed"}:{}),
 }).data;
}

export class ArtifactWriteResponseError extends Error { constructor() { super("GitHub returned an invalid write response."); } }


export function getArtifactRepositoryBackend(env = process.env): ArtifactRepositoryBackend {
  const value = env.ARTIFACT_REPOSITORY;
  if (value === "github") return value;
  if (value === "file" && env.NODE_ENV !== "production") return value;
  if (value === "file") throw new ArtifactRepositoryConfigurationError("ARTIFACT_REPOSITORY=file is not supported in production.");
  if (!value && env.NODE_ENV !== "production") return "file";
  throw new ArtifactRepositoryConfigurationError(value ? `Unsupported ARTIFACT_REPOSITORY value: ${value}` : "ARTIFACT_REPOSITORY is required in production.");
}

export class GitHubArtifactRepository implements ArtifactRepository {
  private readonly branch: string;
  private readonly rootPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly logger: Pick<Console, "info" | "error">;
  private readonly variationGeneration: VariationGeneration;
  private readonly credentialPromises = new Map<RepositoryCredentialCapability, Promise<string>>();
  private readonly config: GitHubArtifactRepositoryConfig;

  constructor(config: GitHubArtifactRepositoryConfig) {
    this.config = config;
    this.branch = config.branch ?? defaultGitHubArtifactBranch;
    this.rootPath = trimSlashes(config.rootPath ?? defaultGitHubArtifactRoot);
    this.fetchImpl = config.fetch ?? fetch;
    this.sleep = config.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.logger = config.logger ?? console;
    this.variationGeneration = { now: config.now ?? (() => new Date()), randomBytes: config.randomBytes ?? secureRandomBytes };
  }

  async list(): Promise<Artifact[]> {
    const tree = await this.fetchTree("read");
    const files = tree
      .filter((entry) => entry.type === "blob" && typeof entry.path === "string" && isArtifactMarkdownCandidate(entry.path, this.rootPath))
      .sort((a, b) => a.path!.localeCompare(b.path!));
    this.logger.info(JSON.stringify({ event: "github_artifact_tree_loaded", backend: "github", owner: this.config.owner, repository: this.config.repo, branch: this.branch, rootPath: this.rootPath, treeEntryCount: tree.length, markdownFileCount: files.length }));

    for (const file of files) {
      if (!isSupportedArtifactPath(file.path!, this.rootPath)) throw new ArtifactRepositoryContentError();
    }

    const artifacts = await mapWithConcurrency(files, githubBlobConcurrency,
      async (file) => {
        if (!file.sha) throw new Error(`${file.path}: GitHub tree entry is missing a blob SHA.`);
        const raw = await this.fetchBlob(file.sha, file.path!, "read");
        try { return parseArtifactMarkdown(raw, file.path!, classifyArtifactPath(file.path!, this.rootPath)); } catch (error) { if (error instanceof ArtifactMarkdownParseError) throw new ArtifactRepositoryContentError(error.code); throw error; }
      },
    );

    validateUniqueArtifactIds(artifacts);
    this.logger.info(JSON.stringify({ event: "github_artifacts_loaded", backend: "github", owner: this.config.owner, repository: this.config.repo, parsedArtifactCount: artifacts.length }));
    return artifacts.sort((a, b) => a.title.localeCompare(b.title));
  }

  async findById(id: string): Promise<Artifact | undefined> {
    const artifacts = await this.list();
    return artifacts.find((artifact) => artifact.id === id);
  }

  async findByIdWithRevision(id: string): Promise<ArtifactWithRevision | undefined> {
    const tree = await this.fetchTree("read");
    const artifacts = await this.artifactsFromTree(tree, "read");
    const artifact = artifacts.find((candidate) => candidate.id === id);
    if (!artifact) return undefined;
    const entry = tree.find((candidate) => candidate.type === "blob" && candidate.path === artifact.path);
    if (typeof entry?.sha !== "string" || !entry.sha.trim()) throw new ArtifactRepositoryContentError();
    return { artifact, currentFileSha: entry.sha };
  }

  async getBaseRevision(): Promise<string> {
    return this.resolveBranch("read");
  }

  private async resolveBranch(capability: RepositoryCredentialCapability, operation?: ArtifactOperation): Promise<string> {
    const ref = await this.githubJson<{ object?: { sha?: string } }>(this.githubUrl(`/git/ref/heads/${encodeURIComponent(this.branch)}`), "tree", undefined, capability, "content", operation, "no-store");
    if (typeof ref.object?.sha !== "string" || !/^[a-f0-9]{7,64}$/i.test(ref.object.sha)) throw new ArtifactRepositoryContentError();
    return ref.object.sha;
  }

  async loadCatalogue(revision?: string, maxArtifacts?: number): Promise<RepositoryCatalogue> {
    const resolvedRevision = revision ?? await this.getBaseRevision();
    const tree = await this.fetchTree("read", resolvedRevision);
    const artifacts = await this.artifactsFromTree(tree, "read", undefined, maxArtifacts);
    const fileShas: Record<string, string> = {};
    for (const artifact of artifacts) {
      const sha = tree.find((entry) => entry.type === "blob" && entry.path === artifact.path)?.sha;
      if (!sha || !/^[a-f0-9]{7,64}$/i.test(sha)) throw new ArtifactRepositoryContentError();
      fileShas[artifact.id] = sha;
    }
    return { artifacts: artifacts.sort((a, b) => a.title.localeCompare(b.title)), revision: resolvedRevision, fileShas };
  }

  async diagnoseCatalogue(revision?: string): Promise<RepositoryValidationReport> {
    const operation = new ArtifactOperation("validation", this.logger, this.config.operationId);
    return operation.run("diagnostic_validation", async () => {
      try {
        return await withGitHubDeadline(signal => {
          operation.signal = signal;
          return this.diagnoseSnapshot(revision, operation);
        }, this.config.validationTimeoutMs ?? ARTIFACT_VALIDATION_TIMEOUT_MS, this.config.signal);
      } catch (error) {
        if (error instanceof GitHubRequestTimeoutError || this.config.signal?.aborted) {
          throw new ArtifactRepositoryUnavailableError(undefined, this.config.signal?.aborted ? "aborted" : "timeout");
        }
        throw error;
      }
    });
  }

  private async diagnoseSnapshot(revision: string | undefined, operation: ArtifactOperation): Promise<RepositoryValidationReport> {
    const resolvedRevision = revision ?? await this.resolveBranch("read", operation);
    const tree = await this.fetchTree("read", resolvedRevision, operation);
    const files = tree.filter((entry) => entry.type === "blob" && typeof entry.path === "string" && isArtifactMarkdownCandidate(entry.path, this.rootPath));
    const results = await mapWithConcurrency(files, githubBlobConcurrency, async (file, entryIndex) => {
      const safePath = typeof file.path === "string" && isSupportedArtifactPath(file.path, this.rootPath) ? file.path : "[unsafe repository path]";
      if (safePath.startsWith("[")) return { entryIndex, error: { path: safePath, code: "invalid_path", message: "Artifact path is not a safe repository-relative path under the configured root." } as ArtifactValidationDiagnostic };
      if (!file.sha || !/^[a-f0-9]{7,64}$/i.test(file.sha)) return { entryIndex, error: { path: safePath, code: "missing_blob_sha", message: "GitHub did not provide a valid blob revision." } as ArtifactValidationDiagnostic };
      if (typeof file.size === "number" && file.size > MAX_SERIALIZED_ARTIFACT_BYTES) return { entryIndex, error: { path: safePath, code: "blob_too_large", message: "Artifact exceeds the maximum allowed size." } as ArtifactValidationDiagnostic };
      try { return { entryIndex, artifact: parseArtifactMarkdown(await this.fetchBlob(file.sha, safePath, "read", operation), safePath, classifyArtifactPath(safePath, this.rootPath)) }; }
      catch (error) {
        if (error instanceof ArtifactRepositoryUnavailableError || error instanceof ArtifactRepositoryAccessError) throw error;
        if (error instanceof ArtifactBlobDiagnosticError) return { entryIndex, error: { path: safePath, code: error.code, message: error.code === "unsupported_encoding" ? "Artifact blob encoding is unsupported." : error.code === "blob_unavailable" ? "Artifact blob is unavailable." : "Artifact exceeds the maximum allowed size." } as ArtifactValidationDiagnostic };
        const code: ArtifactValidationDiagnostic["code"] = error instanceof ArtifactMarkdownParseError ? error.code : "invalid_metadata";
        return { entryIndex, error: { path: safePath, code, message: code === "invalid_body" ? "Artifact body is invalid." : code === "invalid_front_matter" ? "Artifact front matter is invalid." : "Artifact metadata is invalid." } as ArtifactValidationDiagnostic };
      }
    });
    const valid = results.flatMap((result) => result.artifact ? [result.artifact] : []);
    const diagnostics = results.flatMap((result) => result.error ? [{ entryIndex: result.entryIndex, error: result.error }] : []);
    const byId = new Map<string, typeof results>(); for (const result of results) if (result.artifact) byId.set(result.artifact.id, [...(byId.get(result.artifact.id) ?? []), result]);
    for (const duplicates of byId.values()) if (duplicates.length > 1) for (const result of duplicates) diagnostics.push({ entryIndex: result.entryIndex, error: { path: result.artifact!.path, code: "duplicate_id", message: "Artifact ID is duplicated by another valid file." } });
    const invalidEntries = new Set(diagnostics.map((item) => item.entryIndex));
    const errors = diagnostics.slice(0, 50).map((item) => item.error);
    return { revision: resolvedRevision, validCount: valid.length - results.filter((result) => result.artifact && invalidEntries.has(result.entryIndex)).length, invalidCount: invalidEntries.size, errors, omittedErrorCount: Math.max(0, diagnostics.length - errors.length) };
  }

  async create(input: CreateArtifactInput): Promise<ArtifactWriteResult> {
    if (!/^[A-Za-z0-9-]+$/.test(input.actorLogin)) throw new ArtifactWriteValidationError();
    const operation = new ArtifactOperation("artifact_create", this.logger, this.config.operationId);
    const prepared = await operation.run("content_validation", async () => prepareArtifactWrite(input.metadata, input.body));
    return this.createValidatedArtifactAtPath({ metadata: prepared.metadata, body: input.body, path: this.artifactPath(prepared.metadata), actorLogin: input.actorLogin, commitMessage: `Create artifact ${prepared.metadata.id} (requested by @${input.actorLogin})`, prepared, operation });
  }

  async update(input: UpdateArtifactInput): Promise<ArtifactWriteResult> {
    if (!/^[A-Za-z0-9-]+$/.test(input.actorLogin)) throw new ArtifactWriteValidationError();
    const operation = new ArtifactOperation("artifact_edit", this.logger, this.config.operationId);
    const { metadata, markdown } = await operation.run("content_validation", async () => prepareArtifactWrite(input.metadata, input.body));
    if (metadata.id !== input.id || !input.currentFileSha.trim()) throw new ArtifactWriteValidationError();
    const tree = await this.fetchTree("write", this.branch, operation);
    const artifacts = await this.artifactsFromTree(tree, "write", operation);
    const artifact = artifacts.find((candidate) => candidate.id === input.id);
    if (!artifact) throw new ArtifactNotFoundError();
    const entry = tree.find((candidate) => candidate.type === "blob" && candidate.path === artifact.path);
    if (!entry?.sha) throw new ArtifactWriteResponseError();
    if (entry.sha !== input.currentFileSha) throw new ArtifactWriteConflictError();
    if (!isSupportedArtifactMutationPath(artifact.path, this.rootPath)) throw new ArtifactRepositoryContentError();
    validateImmutableArtifactMetadata(artifact, metadata);
    return this.writeContents(artifact.path, metadata.id, markdown, `Update artifact ${metadata.id} (requested by @${input.actorLogin})`, input.currentFileSha, operation);
  }

  async delete(input: DeleteArtifactInput): Promise<ArtifactDeleteResult> {
    const operation = new ArtifactOperation("artifact_delete", this.logger, this.config.operationId);
    const { path: artifactPath } = await this.resolveDeletion(input, "write", operation);
    return this.deleteContents(artifactPath, input, operation);
  }

  async createVariation(input: CreateVariationInput): Promise<CreateVariationResult> {
    if (!/^[A-Za-z0-9-]+$/.test(input.actorLogin)) throw new ArtifactWriteValidationError();
    const operation = new ArtifactOperation("variation_create", this.logger, this.config.operationId);
    const { id, metadata } = prepareVariation(input.source, input.title, this.variationGeneration);
    const path = canonicalArtifactWritePath(metadata.type, id, this.rootPath);
    if (!path) throw new ArtifactWriteValidationError();
    const result = await this.createValidatedArtifactAtPath({ metadata, body: input.body.trim(), path, actorLogin: input.actorLogin, commitMessage: `Create variation ${id} from ${input.source.id} (requested by @${input.actorLogin})`, operation });
    return { id, path: result.path, fileSha: result.fileSha, commitSha: result.commitSha, commitUrl: result.commitUrl, repositoryRevision: result.repositoryRevision };
  }

  private async resolveDeletion(input: DeleteArtifactInput, capability: RepositoryCredentialCapability, operation: ArtifactOperation) {
    if (!/^[A-Za-z0-9-]+$/.test(input.actorLogin) || !input.currentFileSha.trim()) throw new ArtifactWriteValidationError();
    const tree = await this.fetchTree(capability, this.branch, operation);
    const artifacts = await this.artifactsFromTree(tree, capability, operation);
    const artifact = artifacts.find((candidate) => candidate.id === input.id);
    if (!artifact) throw new ArtifactNotFoundError();
    if (!isSupportedArtifactMutationPath(artifact.path, this.rootPath)) throw new ArtifactRepositoryContentError();
    const entry = tree.find((candidate) => candidate.type === "blob" && candidate.path === artifact.path);
    if (!entry?.sha) throw new ArtifactRepositoryContentError();
    if (entry.sha !== input.currentFileSha) throw new ArtifactWriteConflictError();
    return { artifact, path: artifact.path };
  }

  private async deleteContents(filePath: string, input: DeleteArtifactInput, operation: ArtifactOperation): Promise<ArtifactDeleteResult> {
    const credential = await this.writeCredential(operation);
    if (this.config.signal?.aborted) throw new ArtifactRepositoryUnavailableError();
    const started = Date.now();
    operation.mutation = "uncertain";
    operation.log("mutation_put", "started", started);
    const state: { stage: "mutation_put" | "mutation_response"; status?: number } = {stage:"mutation_put"};
    try {
      const result = await withGitHubDeadline(async signal => {
        const response = await this.fetchImpl(this.githubUrl(`/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`), { method: "DELETE", redirect: "manual", signal, headers: { accept: "application/vnd.github+json", authorization: `Bearer ${credential}`, "content-type": "application/json", "user-agent": "artifact-dev-toolkit", "x-github-api-version": "2022-11-28" }, body: JSON.stringify({ message: `Delete artifact ${input.id} (requested by @${input.actorLogin})`, sha: input.currentFileSha, branch: this.branch }) });
        state.status = response.status;
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          if (response.status === 401) throw new ArtifactWriteAuthenticationError();
          if (response.status === 403) throw new ArtifactWritePermissionError();
          if ([404,409,422].includes(response.status)) throw new ArtifactWriteConflictError();
          throw new ArtifactMutationUncertainError(response.status,"http_rejected");
        }
        state.stage = "mutation_response";
        const parsed = z.object({ content: z.null(), commit: z.object({ sha: z.string().min(1), html_url: z.string().url() }) })
          .safeParse(await readResponseJson(response, 131_072));
        if (!parsed.success || !parsed.data.commit.html_url.startsWith("https://github.com/")) throw new ArtifactMutationUncertainError(response.status,"response_schema_invalid");
        return { artifactId: input.id, path: filePath, commitSha: parsed.data.commit.sha, commitUrl: parsed.data.commit.html_url, repositoryRevision: parsed.data.commit.sha };
      }, this.config.requestTimeoutMs);
      operation.mutation = "committed";
      operation.log("mutation_response", "success", started, state.status);
      return result;
    } catch (error) {
      operation.log(state.stage, "failure", started, state.status, 0, "mutation_failed");
      if (error instanceof ArtifactWriteAuthenticationError || error instanceof ArtifactWritePermissionError || error instanceof ArtifactWriteConflictError || error instanceof ArtifactMutationUncertainError) throw error;
      const cause=error instanceof GitHubRequestTimeoutError?"timeout":error instanceof ResponseJsonError?error.causeCode:
        state.stage==="mutation_response"?"response_schema_invalid":classifyTransportException(error).reason;
      throw new ArtifactMutationUncertainError(state.status,cause);
    }
  }

  private async createValidatedArtifactAtPath(input: { metadata: ArtifactMetadata; body: string; path: string; actorLogin: string; commitMessage: string; prepared?: ReturnType<typeof prepareArtifactWrite>; operation: ArtifactOperation }): Promise<ArtifactWriteResult> {
    const operation = input.operation;
    const { metadata, markdown } = input.prepared ?? await operation.run("content_validation", async () => prepareArtifactWrite(input.metadata, input.body));
    const expectedPath = canonicalArtifactWritePath(metadata.type, metadata.id, this.rootPath);
    if (!expectedPath || input.path !== expectedPath) throw new ArtifactWriteValidationError();
    const tree = await this.fetchTree("write", this.branch, operation);
    if (tree.some((entry) => entry.type === "blob" && entry.path === input.path)) throw new ArtifactDuplicateError();
    const artifacts = await this.artifactsFromTree(tree, "write", operation);
    if (artifacts.some((artifact) => artifact.id === metadata.id)) throw new ArtifactDuplicateError();
    return this.writeContents(input.path, metadata.id, markdown, input.commitMessage, undefined, operation);
  }

  private githubUrl(pathname: string) {
    return `${githubApiBaseUrl}/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}${pathname}`;
  }

  private artifactPath(metadata: ArtifactMetadata) {
    const target = canonicalArtifactWritePath(metadata.type, metadata.id, this.rootPath);
    if (!target) throw new ArtifactWriteValidationError();
    return target;
  }

  private async artifactsFromTree(tree: GitHubTreeEntry[], capability: RepositoryCredentialCapability, operation?: ArtifactOperation, maxArtifacts?: number) {
    const files = tree.filter((entry) => entry.type === "blob" && typeof entry.path === "string" && isArtifactMarkdownCandidate(entry.path, this.rootPath));
    if (maxArtifacts !== undefined && files.length > maxArtifacts) throw new AutomaticCatalogueBudgetExceeded();
    const artifacts = await mapWithConcurrency(files, githubBlobConcurrency, async (file) => {
      if (!file.path || !file.sha) throw new ArtifactRepositoryContentError();
      const layout = classifyArtifactPath(file.path, this.rootPath);
      if (!layout) throw new ArtifactRepositoryContentError();
      try {
        const raw = await this.fetchBlob(file.sha, file.path, capability, operation);
        const parse = async () => parseArtifactMarkdown(raw, file.path!, layout);
        return operation ? await operation.run("content_validation", parse) : await parse();
      } catch (error) { if (error instanceof ArtifactMarkdownParseError) throw new ArtifactRepositoryContentError(error.code); throw error; }
    });
    if (operation) await operation.run("content_validation", async () => validateUniqueArtifactIds(artifacts));
    else validateUniqueArtifactIds(artifacts);
    return artifacts;
  }

  private async writeContents(filePath: string, artifactId: string, markdown: string, commitMessage: string, sha?: string, operation = new ArtifactOperation("artifact_edit", this.logger, this.config.operationId)): Promise<ArtifactWriteResult> {
    const credential = await this.writeCredential(operation);
    if (this.config.signal?.aborted) throw new ArtifactRepositoryUnavailableError();
    const started = Date.now();
    operation.mutation = "uncertain";
    operation.log("mutation_put", "started", started);
    try {
      const result = await writeGitHubContents({url:this.githubUrl(`/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`),token:credential,path:filePath,markdown,message:commitMessage,branch:this.branch,sha,fetchImpl:this.fetchImpl,timeoutMs:this.config.requestTimeoutMs});
      operation.mutation = "committed";
      operation.log("mutation_response", "success", started);
      return {artifactId, ...result};
    } catch(error) {
      if (error instanceof GitContentWriteError) {
        operation.log(error.stage, "failure", started, error.status, 0, error.code);
        if(error.code === "authentication") throw new ArtifactWriteAuthenticationError();
        if(error.code === "permission") throw new ArtifactWritePermissionError();
        if(error.status === 404 || error.status === 400) throw new ArtifactWriteResponseError();
        if(error.code === "conflict") throw sha ? new ArtifactWriteConflictError() : new ArtifactDuplicateError();
        throw new ArtifactMutationUncertainError(error.status,error.causeCode);
      }
      throw error;
    }
  }

  private async writeCredential(operation?: ArtifactOperation) {
    try { return operation ? await operation.run("write_credential", () => this.credential("write")) : await this.credential("write"); }
    catch (error) {
      if (error instanceof ArtifactWritePermissionError) throw error;
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403 || status === 404) throw new ArtifactWriteAuthenticationError();
      if (error instanceof InstallationCredentialError && error.causeCode) {
        throw new ArtifactRepositoryUnavailableError(status, error.causeCode);
      }
      if (error instanceof GitHubRequestTimeoutError || status === 429 || status === undefined || status >= 500) {
        throw new ArtifactRepositoryUnavailableError(status, error instanceof GitHubRequestTimeoutError ? "timeout" : undefined);
      }
      throw new ArtifactRepositoryConfigurationError("Installation credential could not be created.");
    }
  }

  private async credential(capability: RepositoryCredentialCapability): Promise<string> {
    let promise = this.credentialPromises.get(capability);
    if (!promise) {
      promise = withGitHubDeadline(() => this.config.credentialProvider(capability), this.config.requestTimeoutMs, this.config.signal).then((credential) => {
        const contentsAllowed = capability === "read"
          ? credential.permissions.contents === "read" || credential.permissions.contents === "write"
          : credential.permissions.contents === "write";
        if (!contentsAllowed) {
          if (capability === "write") throw new ArtifactWritePermissionError();
          throw new ArtifactRepositoryAccessError();
        }
        return credential.token;
      });
      this.credentialPromises.set(capability, promise);
    }
    return promise;
  }

  private retryDelay(response: Response | undefined, attempt: number) {
    const retryAfter = response?.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const milliseconds = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(milliseconds)) return Math.min(githubMaximumRetryDelayMs, Math.max(0, milliseconds));
    }
    return Math.min(githubMaximumRetryDelayMs, 100 * (2 ** (attempt - 1)));
  }

  private async githubJson<T>(url: string, operation: "tree" | "blob", filePath?: string, capability: RepositoryCredentialCapability = "read", notFound: "branch" | "content" | "repository" = "content", trace?: ArtifactOperation, cache?: RequestCache): Promise<T> {
    const parentSignal = trace?.signal ?? this.config.signal;
    let credential: string;
    try {
      credential = capability === "write" && trace ? await trace.run("write_credential", () => this.credential(capability)) : await this.credential(capability);
    } catch (error) {
      if (error instanceof ArtifactWritePermissionError || error instanceof ArtifactRepositoryAccessError || error instanceof ArtifactWriteAuthenticationError || error instanceof ArtifactRepositoryUnavailableError) throw error;
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403 || status === 404) throw new ArtifactRepositoryAccessError();
      if (error instanceof InstallationCredentialError && error.causeCode) throw new ArtifactRepositoryUnavailableError(status, error.causeCode);
      if (status === 429 || (typeof status === "number" && status >= 500) || status === undefined) {
        throw new ArtifactRepositoryUnavailableError(status, error instanceof GitHubRequestTimeoutError ? "timeout" : undefined);
      }
      throw new ArtifactRepositoryConfigurationError("Installation credential could not be created.");
    }
    const started = Date.now(), stage = operation === "tree" ? "preflight_tree" : "preflight_blob";
    for (let attempt = 1; attempt <= githubMaxAttempts; attempt++) {
      if (parentSignal?.aborted) throw new ArtifactRepositoryUnavailableError(undefined, "aborted");
      let response: Response | undefined;
      try {
        const value = await withGitHubDeadline(async signal => {
          response = await this.fetchImpl(url, {
            redirect: "manual", signal, ...(cache ? { cache } : {}),
            headers: { accept: "application/vnd.github+json", authorization: `Bearer ${credential}`, "user-agent": "artifact-dev-toolkit", "x-github-api-version": "2022-11-28" },
          });
          if (response.ok) return await readResponseJson(response,16 * 1024 * 1024) as T;
          void response.body?.cancel().catch(() => undefined);
          return undefined;
        }, this.config.requestTimeoutMs, parentSignal);
        if (response!.ok) { trace?.log(stage, "success", started, response!.status, attempt - 1); return value as T; }
      } catch (error) {
        const unreadable=error instanceof ResponseJsonError&&error.causeCode==="response_body_unreadable";
        const transient = unreadable||error instanceof TypeError || error instanceof GitHubRequestTimeoutError || parentSignal?.aborted;
        trace?.log(stage, "failure", started, response?.status, attempt - 1, parentSignal?.aborted ? "cancelled" : error instanceof GitHubRequestTimeoutError ? "timeout" : transient ? "network" : "invalid_response");
        if (!transient && response?.ok) throw new ArtifactRepositoryContentError(
          error instanceof ResponseJsonError?error.causeCode:"response_schema_invalid");
        if (attempt < githubMaxAttempts && !parentSignal?.aborted) {
          this.logRetry(operation, undefined, attempt + 1);
          await withGitHubDeadline(() => this.sleep(this.retryDelay(undefined, attempt)), this.config.requestTimeoutMs, parentSignal).catch(() => { throw new ArtifactRepositoryUnavailableError(); });
          continue;
        }
        this.logFailure(operation, undefined, attempt);
        throw new ArtifactRepositoryUnavailableError(response?.status,parentSignal?.aborted?"aborted":
          error instanceof GitHubRequestTimeoutError?"timeout":error instanceof ResponseJsonError?error.causeCode:classifyTransportException(error).reason);
      }
      const status = response!.status;
      const retryable = status === 429 || status >= 500 && status <= 599;
      trace?.log(stage, "failure", started, status, attempt - 1, retryable ? "temporary_unavailable" : "request_rejected");
      if (!retryable) {
        if (status === 401 || status === 403) throw new ArtifactRepositoryAccessError();
        if (status === 404 && url.includes("/git/ref/heads/")) throw new ArtifactBranchNotFoundError();
        if (status === 404 && operation === "blob" && filePath) throw new ArtifactBlobDiagnosticError("blob_unavailable");
        if (status === 404 && notFound === "branch") throw new ArtifactBranchNotFoundError();
        if (status === 404 && notFound === "repository") throw new ArtifactRepositoryNotFoundError();
        throw new ArtifactRepositoryContentError("unexpected_http_status", status);
      }
      if (attempt < githubMaxAttempts) {
        this.logRetry(operation, status, attempt + 1);
        await withGitHubDeadline(() => this.sleep(this.retryDelay(response, attempt)), this.config.requestTimeoutMs, parentSignal).catch(() => { throw new ArtifactRepositoryUnavailableError(); });
        continue;
      }
      this.logFailure(operation, status, attempt);
      throw new ArtifactRepositoryUnavailableError(status);
    }
    throw new ArtifactRepositoryUnavailableError();
  }

  private logRetry(operation: "tree" | "blob", status: number | undefined, attempt: number) {
    this.logger.info(JSON.stringify({ event: "github_artifact_request_retry", operation, ...(status === undefined ? {} : { status }), attempt, maxAttempts: githubMaxAttempts }));
  }

  private logFailure(operation: "tree" | "blob", status: number | undefined, attempts: number) {
    this.logger.error(JSON.stringify({ event: "github_artifact_request_failed", operation, category: "temporary_unavailable", ...(status === undefined ? {} : { status }), attempts }));
  }

  private async fetchTree(capability: RepositoryCredentialCapability, revision = this.branch, operation?: ArtifactOperation) {
    const tree = await this.githubJson<GitHubTreeResponse>(this.githubUrl(`/git/trees/${encodeURIComponent(revision)}?recursive=1`), "tree", undefined, capability, revision === this.branch ? "branch" : "content", operation);
    if (!tree || !Array.isArray(tree.tree)) throw new ArtifactRepositoryContentError("response_schema_invalid");
    if (tree.truncated) throw new ArtifactRepositoryContentError("artifact_tree_truncated");
    return tree.tree;
  }

  private async fetchBlob(sha: string, filePath: string, capability: RepositoryCredentialCapability, operation?: ArtifactOperation) {
    const blob = await this.githubJson<GitHubBlobResponse>(this.githubUrl(`/git/blobs/${encodeURIComponent(sha)}`), "blob", filePath, capability, "content", operation);
    if (typeof blob.size === "number" && blob.size > MAX_SERIALIZED_ARTIFACT_BYTES) {
      throw new ArtifactBlobDiagnosticError("blob_too_large");
    }
    if (blob.encoding !== "base64" || typeof blob.content !== "string") {
      throw new ArtifactBlobDiagnosticError("unsupported_encoding");
    }
    const normalized = blob.content.replace(/\s+/g, "");
    const decoded = Buffer.from(normalized, "base64");
    if (decoded.byteLength > MAX_SERIALIZED_ARTIFACT_BYTES) throw new ArtifactBlobDiagnosticError("blob_too_large");
    return decoded.toString("utf8");
  }
}

class ArtifactBlobDiagnosticError extends ArtifactRepositoryContentError { readonly code: "unsupported_encoding" | "blob_too_large" | "blob_unavailable"; constructor(code: "unsupported_encoding" | "blob_too_large" | "blob_unavailable") { super(); this.code = code; } }


export function createArtifactRepository(access: RepositoryAccessContext, options: { signal?: AbortSignal; operationId?: string } = {}): ArtifactRepository {
  const backend = getArtifactRepositoryBackend();
  console.info(JSON.stringify({ event: "artifact_repository_selected", backend }));
  if (backend === "file") return new FileArtifactRepository();
  const owner = process.env.GITHUB_ARTIFACT_REPOSITORY_OWNER;
  const repo = process.env.GITHUB_ARTIFACT_REPOSITORY_NAME;
  const branch = process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? defaultGitHubArtifactBranch;
  const rootPath = trimSlashes(defaultGitHubArtifactRoot);
  if (!owner || !repo || !branch) throw new ArtifactRepositoryConfigurationError("GitHub artifact repository configuration is incomplete.");
  if (access.owner.toLowerCase() !== owner.toLowerCase() || access.repo.toLowerCase() !== repo.toLowerCase() || !Number.isSafeInteger(access.repositoryId)) throw new ArtifactRepositoryConfigurationError("Repository access context does not match configuration.");
  return new GitHubArtifactRepository({ owner: access.owner, repo: access.repo, branch, rootPath, credentialProvider: access.installationCredentialProvider, signal: options.signal, operationId: options.operationId });
}
