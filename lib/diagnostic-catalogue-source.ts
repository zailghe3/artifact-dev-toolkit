import { MAX_SERIALIZED_ARTIFACT_BYTES, parseArtifactMarkdown, validateUniqueArtifactIds, ArtifactMarkdownParseError } from "./artifact-contract.ts";
import { ArtifactRepositoryAccessError, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError,
  type RepositoryCatalogue, type Artifact } from "./artifact-repository.ts";
import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import { withGitHubDeadline, GitHubRequestTimeoutError } from "./github-request.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { classifyArtifactPath, isArtifactMarkdownCandidate } from "./repository-layout.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";

export type CatalogueEntry = { artifact: Artifact; fileSha: string };
export type DiagnosticCatalogueSource = {
  getBaseRevision(): Promise<string>;
  loadCatalogue(revision: string, previous: readonly CatalogueEntry[], maxChangedArtifacts: number): Promise<RepositoryCatalogue>;
};

export class AutomaticCatalogueBudgetExceeded extends Error {
  constructor() { super("The catalogue exceeds the automatic refresh budget."); }
}

const shaPattern = /^[a-f0-9]{7,64}$/i;
const maxResponseBytes = 2 * 1024 * 1024;

/** Each diagnostic request owns this source and its deadline. Normal repository retry policy is independent. */
export function diagnosticCatalogueSource(access: RepositoryAccessContext, branch: string,
  signal: AbortSignal, fetchImpl = fetch): DiagnosticCatalogueSource {
  const base = `https://api.github.com/repos/${encodeURIComponent(access.owner)}/${encodeURIComponent(access.repo)}`;
  async function read<T>(path: string): Promise<T> {
    const credential = await access.installationCredentialProvider("read");
    try {
      return await withGitHubDeadline(async requestSignal => {
        const response = await fetchImpl(base + path, {
          cache: "no-store", redirect: "manual", signal: requestSignal,
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${credential.token}`,
            "user-agent": "artifact-dev-toolkit", "x-github-api-version": "2022-11-28" },
        });
        if (response.ok) return await readResponseJson(response, maxResponseBytes) as T;
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) throw new ArtifactRepositoryAccessError();
        if (response.status === 429 || response.status >= 500) throw new ArtifactRepositoryUnavailableError(response.status);
        throw new ArtifactRepositoryContentError("unexpected_http_status", response.status);
      }, undefined, signal);
    } catch (error) {
      if (error instanceof ArtifactRepositoryAccessError || error instanceof ArtifactRepositoryUnavailableError ||
        error instanceof ArtifactRepositoryContentError) throw error;
      if (error instanceof ResponseJsonError) {
        if (error.causeCode === "response_too_large") throw new AutomaticCatalogueBudgetExceeded();
        if (error.causeCode === "response_body_unreadable") throw new ArtifactRepositoryUnavailableError(undefined, error.causeCode);
        throw new ArtifactRepositoryContentError(error.causeCode);
      }
      throw new ArtifactRepositoryUnavailableError(undefined, signal.aborted || error instanceof GitHubRequestTimeoutError
        ? "timeout" : classifyTransportException(error).reason);
    }
  }

  async function readArtifact(file: { path: string; sha: string }): Promise<Artifact> {
    const blob = await read<{ encoding?: unknown; content?: unknown; size?: unknown }>(`/git/blobs/${file.sha}`);
    if (blob?.encoding !== "base64" || typeof blob.content !== "string" ||
      typeof blob.size === "number" && blob.size > MAX_SERIALIZED_ARTIFACT_BYTES) throw new ArtifactRepositoryContentError();
    const contents = Buffer.from(blob.content.replace(/\s+/g, ""), "base64");
    if (contents.byteLength > MAX_SERIALIZED_ARTIFACT_BYTES) throw new ArtifactRepositoryContentError();
    try {
      return parseArtifactMarkdown(contents.toString("utf8"), file.path);
    } catch (error) {
      if (error instanceof ArtifactMarkdownParseError) throw new ArtifactRepositoryContentError(error.code);
      throw error;
    }
  }

  return {
    async getBaseRevision() {
      const ref = await read<{ object?: { sha?: unknown } }>(`/git/ref/heads/${encodeURIComponent(branch)}`);
      const sha = ref?.object?.sha;
      if (typeof sha !== "string" || !shaPattern.test(sha)) throw new ArtifactRepositoryContentError();
      return sha;
    },
    async loadCatalogue(revision, previous, maxChangedArtifacts) {
      if (!shaPattern.test(revision)) throw new ArtifactRepositoryContentError();
      const result = await read<{ tree?: { type?: unknown; path?: unknown; sha?: unknown }[]; truncated?: boolean }>(
        `/git/trees/${revision}?recursive=1`);
      if (!Array.isArray(result?.tree)) throw new ArtifactRepositoryContentError();
      if (result.truncated) throw new ArtifactRepositoryContentError("artifact_tree_truncated");

      const cached = new Map(previous.map(entry => [entry.artifact.path, entry]));
      const paths = new Set<string>();
      const entries = new Map<string, CatalogueEntry>();
      const changed: { path: string; sha: string }[] = [];
      for (const file of result.tree) {
        if (file?.type !== "blob" || typeof file.path !== "string" || !isArtifactMarkdownCandidate(file.path)) continue;
        if (!classifyArtifactPath(file.path) || paths.has(file.path) || typeof file.sha !== "string" || !shaPattern.test(file.sha)) {
          throw new ArtifactRepositoryContentError();
        }
        paths.add(file.path);
        const existing = cached.get(file.path);
        if (existing?.fileSha === file.sha) entries.set(file.path, existing);
        else changed.push({ path: file.path, sha: file.sha });
      }
      if (changed.length > maxChangedArtifacts) throw new AutomaticCatalogueBudgetExceeded();
      for (let start = 0; start < changed.length; start += 4) {
        const batch = changed.slice(start, start + 4);
        await Promise.all(batch.map(async file => entries.set(file.path, { artifact: await readArtifact(file), fileSha: file.sha })));
      }
      const artifacts = [...paths].map(path => entries.get(path)!.artifact);
      validateUniqueArtifactIds(artifacts);
      return { revision, artifacts: artifacts.sort((a, b) => a.title.localeCompare(b.title)),
        fileShas: Object.fromEntries([...entries.values()].map(entry => [entry.artifact.id, entry.fileSha])) };
    },
  };
}
