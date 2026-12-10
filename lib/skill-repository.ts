import { createHash } from "node:crypto";
import { z } from "zod";
import { skillIdSchema, skillRevisionSchema } from "../adt-runtime/src/skill-contract.ts";
import { assertNoSecrets, ArtifactSecretRejectedError } from "./artifact-repository.ts";
import { readResponseJson } from "./bounded-json.ts";
import type { RepositoryCredential, RepositoryCredentialCapability } from "./github-app.ts";
import { withGitHubDeadline } from "./github-request.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { decodeSkillText, MAX_SKILL_ENTRY_BYTES, MAX_SKILL_FILE_BYTES, MAX_SKILL_PATH, parseSkillEntry, SKILL_ENTRY,
  SKILL_ROOT, SkillError, skillFileKind, skillPathSegments, validateSkillPackage, validateSkillPaths, type SkillPackageFile } from "./skill-package.ts";

const MAX_SKILLS = 100;
const oid = skillRevisionSchema;
const treeEntry = z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: oid, size: z.number().int().nonnegative().optional() });
const treeResponse = z.object({ sha: oid, tree: z.array(treeEntry).max(10000), truncated: z.literal(false) });
type Entry = z.infer<typeof treeEntry>;
type WriteFile = { path: string; sha: string; mode: "100644" | "100755"; bytes: Uint8Array };
type Scope = { owner: string; repo: string; branch: string; repositoryId?: number };
const commitTree = (commit: string) => z.object({ sha: z.literal(commit), tree: z.object({ sha: oid }) });
type Credential = (capability: RepositoryCredentialCapability) => Promise<RepositoryCredential>;
export type SkillSummary = { id: string; revision: string; description: string };
const tree = (entry: Entry) => entry.type === "tree" && entry.mode === "040000";
const blob = (entry: Entry) => entry.type === "blob" && ["100644", "100755"].includes(entry.mode);
const gitBlobId = (bytes: Uint8Array) => createHash("sha1").update(`blob ${bytes.length}\u0000`).update(bytes).digest("hex");

export function decodeSkillBase64(value: string) {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > MAX_SKILL_FILE_BYTES || bytes.toString("base64") !== value) throw new SkillError("skill_invalid");
  return bytes;
}

function validateTextForStorage(file: SkillPackageFile) {
  if (skillFileKind(file.path) !== "text") return;
  try { assertNoSecrets(decodeSkillText(file.bytes)); }
  catch (error) { if (error instanceof ArtifactSecretRejectedError) throw new SkillError("skill_invalid"); throw error; }
}

export class GitHubSkillRepository {
  private readonly credentials = new Map<RepositoryCredentialCapability, Promise<RepositoryCredential>>();
  private readonly namespaces = new Map<string, Promise<Entry[]>>();

  private readonly scope: Scope;
  private readonly credential: Credential;
  private readonly fetcher: typeof fetch;

  constructor(scope: Scope, credential: Credential, fetcher: typeof fetch = fetch) {
    this.scope = scope;
    this.credential = credential;
    this.fetcher = fetcher;
  }

  private async request(path: string, capability: "read" | "write", payload?: unknown, publishes = false) {
    let pending = this.credentials.get(capability);
    if (!pending) {
      pending = this.credential(capability);
      this.credentials.set(capability, pending);
    }
    const credential = await pending;
    if (capability === "write" ? credential.permissions.contents !== "write" : !["read", "write"].includes(credential.permissions.contents ?? ""))
      throw new SkillError("skill_read_denied");
    const { owner, repo } = this.scope;
    const url = `https://api.github.com${path === "/graphql" ? path : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${path}`}`;
    try {
      return await withGitHubDeadline(async signal => {
        const response = await this.fetcher(url, { method: payload ? "POST" : "GET", redirect: "manual", cache: "no-store", signal,
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${credential.token}`,
            "user-agent": "artifact-dev-toolkit", ...(payload ? { "content-type": "application/json" } : {}) },
          ...(payload ? { body: JSON.stringify(payload) } : {}) });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          if (response.status === 401 || response.status === 403) throw new SkillError("skill_read_denied");
          throw new SkillError(publishes ? "skill_mutation_uncertain" : "skill_unavailable");
        }
        return readResponseJson(response, 2_000_000);
      }, payload ? 15_000 : 8_000);
    } catch (error) {
      if (error instanceof SkillError) throw error;
      throw new SkillError(publishes ? "skill_mutation_uncertain" : "skill_unavailable");
    }
  }

  private async get<T>(path: string, schema: z.ZodType<T>) {
    const result = schema.safeParse(await this.request(path, "read"));
    if (!result.success) throw new SkillError("skill_unavailable");
    return result.data;
  }

  async head() {
    const ref = await this.get(`/git/ref/heads/${encodeURIComponent(this.scope.branch)}`, z.object({ object: z.object({ type: z.literal("commit"), sha: oid }) }));
    return ref.object.sha;
  }

  private async entries(revision: string, recursive = false) {
    const result = await this.get(`/git/trees/${oid.parse(revision)}${recursive ? "?recursive=1" : ""}`, treeResponse);
    if (result.sha !== revision || new Set(result.tree.map(entry => entry.path)).size !== result.tree.length) throw new SkillError("skill_invalid");
    return result.tree;
  }

  private namespace(commit: string) {
    let entries = this.namespaces.get(commit);
    if (!entries) {
      entries = this.fetchNamespace(commit);
      this.namespaces.set(commit, entries);
    }
    return entries;
  }

  private async fetchNamespace(commit: string) {
    const resolved = await this.get(`/git/commits/${oid.parse(commit)}`, commitTree(commit));
    const root = (await this.entries(resolved.tree.sha)).find(entry => entry.path === SKILL_ROOT);
    if (!root) return [];
    if (!tree(root)) throw new SkillError("skill_invalid");
    const entries = await this.entries(root.sha);
    if (entries.length > MAX_SKILLS || new Set(entries.map(item => item.path.toLowerCase())).size !== entries.length) throw new SkillError("skill_invalid");
    return entries;
  }

  private async packageEntries(entry: Entry) {
    if (!tree(entry) || !skillIdSchema.safeParse(entry.path).success) throw new SkillError("skill_invalid");
    const files = (await this.entries(entry.sha, true)).filter(item => {
      skillPathSegments(item.path);
      if (tree(item)) return false;
      if (!blob(item) || item.size === undefined || item.path === SKILL_ENTRY && (item.mode !== "100644" || item.size > MAX_SKILL_ENTRY_BYTES)) throw new SkillError("skill_invalid");
      return true;
    });
    validateSkillPaths(files.map(file => ({ path: file.path, size: file.size! })));
    return files;
  }

  private async file(entry: Entry): Promise<SkillPackageFile> {
    const result = await this.get(`/git/blobs/${entry.sha}`, z.object({ sha: z.literal(entry.sha), size: z.literal(entry.size!),
      encoding: z.literal("base64"), content: z.string().max(MAX_SKILL_FILE_BYTES * 2) }));
    const bytes = decodeSkillBase64(result.content.replace(/\s+/g, ""));
    if (bytes.length !== entry.size || gitBlobId(bytes) !== entry.sha) throw new SkillError("skill_invalid");
    const file = { path: entry.path, bytes, executable: entry.mode === "100755" };
    validateTextForStorage(file);
    return file;
  }

  private async packageAt(entry: Entry, commit: string) {
    const entries = await this.packageEntries(entry);
    const files: SkillPackageFile[] = [];
    for (let offset = 0; offset < entries.length; offset += 5)
      files.push(...await Promise.all(entries.slice(offset, offset + 5).map(item => this.file(item))));
    return { ...validateSkillPackage(entry.path, files), revision: entry.sha, commit };
  }

  private async packageEntryAt(id: string, commit: string, revision?: string) {
    if (!skillIdSchema.safeParse(id).success) throw new SkillError("skill_invalid");
    const entry = (await this.namespace(commit)).find(item => item.path === id);
    if (!entry) throw new SkillError("skill_missing");
    if (revision !== undefined && entry.sha !== revision) throw new SkillError("skill_changed");
    return entry;
  }

  async read(id: string, commit?: string, revision?: string) {
    const pinned = commit ?? await this.head();
    return this.packageAt(await this.packageEntryAt(id, pinned, revision), pinned);
  }

  async manifest(id: string, commit: string, revision: string) {
    const files = await this.packageEntries(await this.packageEntryAt(id, commit, revision));
    const entry = await this.file(files.find(file => file.path === SKILL_ENTRY)!);
    return { ...parseSkillEntry(id, entry.bytes), resources: files.filter(file => file.path !== SKILL_ENTRY)
      .map(file => ({ path: file.path, size: file.size!, executable: file.mode === "100755" })) };
  }

  async resource(id: string, commit: string, revision: string, path: string, canRead: (file: { path: string; size: number; executable: boolean }) => boolean) {
    const files = await this.packageEntries(await this.packageEntryAt(id, commit, revision));
    const entry = files.find(file => file.path === path && path !== SKILL_ENTRY);
    return entry && canRead({ path, size: entry.size!, executable: entry.mode === "100755" }) ? this.file(entry) : undefined;
  }

  async list() {
    const commit = await this.head();
    const entries = await this.namespace(commit);
    const skills: SkillSummary[] = [];
    let invalid = 0;
    for (let offset = 0; offset < entries.length; offset += 5) {
      const batch = await Promise.all(entries.slice(offset, offset + 5).map(async entry => {
        try {
          const files = await this.packageEntries(entry);
          const manifest = await this.file(files.find(item => item.path === SKILL_ENTRY)!);
          return { id: entry.path, revision: entry.sha, description: parseSkillEntry(entry.path, manifest.bytes).metadata.description };
        } catch (error) { if (error instanceof SkillError && error.code === "skill_invalid") return null; throw error; }
      }));
      for (const skill of batch) { if (skill) skills.push(skill); else invalid++; }
    }
    return { skills, invalid };
  }

  async write(id: string, expected: string | null, files: SkillPackageFile[] | null, actor: string) {
    if (!skillIdSchema.safeParse(id).success || expected !== null && !oid.safeParse(expected).success || !/^[A-Za-z0-9-]{1,80}$/.test(actor) || files === null && expected === null)
      throw new SkillError("skill_invalid");
    if (files) {
      validateSkillPackage(id, files);
      files.forEach(validateTextForStorage);
    }
    const head = await this.head();
    const namespace = await this.namespace(head);
    const entry = namespace.find(item => item.path.toLowerCase() === id);
    if ((entry?.sha ?? null) !== expected || entry && entry.path !== id) throw new SkillError("skill_conflict");
    if (!entry && namespace.length >= MAX_SKILLS) throw new SkillError("skill_invalid");
    const previous = entry ? await this.packageEntries(entry) : [];
    const previousByPath = new Map(previous.map(file => [file.path, file]));
    const next = files?.map(file => ({ ...file, executable: file.executable ?? (previousByPath.get(file.path)?.mode === "100755") }));
    if (next) validateSkillPackage(id, next);
    const desired: WriteFile[] = (next ?? []).map(file => ({ path: file.path, bytes: file.bytes,
      sha: gitBlobId(file.bytes), mode: file.executable ? "100755" : "100644" }));
    const paths = new Set(desired.map(file => file.path));
    const changed = desired.filter(file => {
      const prior = previousByPath.get(file.path);
      return prior?.sha !== file.sha || prior.mode !== file.mode;
    });
    const removed = previous.filter(file => !paths.has(file.path));
    if (!changed.length && !removed.length) return { id, revision: expected, commit: head };

    const message = `${files ? (entry ? "Update" : "Create") : "Delete"} Skill ${id} (via @${actor})`;
    if (previous.some(file => file.mode === "100755") || desired.some(file => file.mode === "100755"))
      return this.writeWithModes(id, head, message, previous, files ? desired : null);

    const fullPath = (path: string) => `${SKILL_ROOT}/${id}/${path}`;
    const result = await this.request("/graphql", "write", {
      query: "mutation WriteSkill($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }",
      variables: { input: { expectedHeadOid: head, branch: { repositoryNameWithOwner: `${this.scope.owner}/${this.scope.repo}`, branchName: this.scope.branch },
        message: { headline: message }, fileChanges: {
          additions: changed.map(file => ({ path: fullPath(file.path), contents: Buffer.from(file.bytes).toString("base64") })),
          deletions: removed.map(file => ({ path: fullPath(file.path) })),
        } } },
    }, true);
    const response = z.object({ data: z.object({ createCommitOnBranch: z.object({ commit: z.object({ oid }) }) }), errors: z.never().optional() }).safeParse(result);
    if (!response.success) {
      const errors = z.object({ errors: z.array(z.object({ type: z.string() })).min(1), data: z.object({ createCommitOnBranch: z.null() }).optional() }).safeParse(result);
      if (errors.success && errors.data.errors.every(error => error.type === "STALE_DATA")) throw new SkillError("skill_conflict");
      throw new SkillError("skill_mutation_uncertain");
    }
    const commit = response.data.data.createCommitOnBranch.commit.oid;
    try {
      return { id, revision: await this.verifyPackage(id, commit, files ? desired : null), commit };
    } catch { throw new SkillError("skill_mutation_uncertain"); }
  }

  private async stage<T>(path: string, data: unknown, schema: z.ZodType<T>) {
    const result = schema.safeParse(await this.request(path, "write", data));
    if (!result.success) throw new SkillError("skill_unavailable");
    return result.data;
  }

  private async verifyPackage(id: string, commit: string, files: WriteFile[] | null) {
    const updated = (await this.namespace(commit)).find(item => item.path === id);
    if (!files && !updated) return null;
    if (files && updated) {
      const expected = new Map(files.map(file => [file.path, file]));
      const actual = await this.packageEntries(updated);
      if (actual.length === files.length && actual.every(file => {
        const wanted = expected.get(file.path);
        return wanted?.sha === file.sha && wanted.mode === file.mode;
      })) return updated.sha;
    }
    throw new SkillError("skill_unavailable");
  }

  private async writeWithModes(id: string, head: string, message: string, previous: Entry[], files: WriteFile[] | null) {
    const [repository, original] = await Promise.all([
      this.get("", z.object({ id: z.number().int(), node_id: z.string().min(1) })),
      this.get(`/git/commits/${head}`, commitTree(head)),
    ]);
    if (this.scope.repositoryId !== undefined && this.scope.repositoryId !== repository.id) throw new SkillError("skill_read_denied");

    let packageTree = null;
    if (files) {
      const knownBlobs = new Set(previous.map(file => file.sha));
      const newBlobs = new Map(files.filter(file => !knownBlobs.has(file.sha)).map(file => [file.sha, file]));
      const pending = [...newBlobs.values()];
      for (let offset = 0; offset < pending.length; offset += 5) {
        await Promise.all(pending.slice(offset, offset + 5).map(file => this.stage("/git/blobs", {
          content: Buffer.from(file.bytes).toString("base64"), encoding: "base64",
        }, z.object({ sha: z.literal(file.sha) }))));
      }
      packageTree = (await this.stage("/git/trees", { tree: files.map(file => ({
        path: file.path, mode: file.mode, type: "blob", sha: file.sha,
      })) }, z.object({ sha: oid }))).sha;
    }
    const target = await this.stage("/git/trees", { base_tree: original.tree.sha,
      tree: [{ path: `${SKILL_ROOT}/${id}`, mode: "040000", type: "tree", sha: packageTree }],
    }, z.object({ sha: oid }));
    const staged = await this.stage("/git/commits", { message, tree: target.sha, parents: [head] },
      z.object({ sha: oid, tree: z.object({ sha: z.literal(target.sha) }), parents: z.tuple([z.object({ sha: z.literal(head) })]) }));
    const revision = await this.verifyPackage(id, staged.sha, files);
    if (revision !== packageTree) throw new SkillError("skill_unavailable");

    // The REST Git Data API preserves modes. The GraphQL ref update compares the exact parent atomically.
    const result = await this.request("/graphql", "write", {
      query: "mutation PublishSkill($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
      variables: { input: { repositoryId: repository.node_id, clientMutationId: staged.sha,
        refUpdates: [{ name: `refs/heads/${this.scope.branch}`, beforeOid: head, afterOid: staged.sha, force: false }],
      } },
    }, true);
    const receipt = z.object({ data: z.object({ updateRefs: z.object({ clientMutationId: z.literal(staged.sha) }) }),
      errors: z.never().optional() }).safeParse(result);
    if (!receipt.success) {
      const refused = z.object({ data: z.object({ updateRefs: z.null() }), errors: z.array(z.object({ type: z.string() })).min(1) }).safeParse(result);
      if (refused.success) {
        const types = refused.data.errors.map(error => error.type);
        if (types.every(type => type === "STALE_DATA")) throw new SkillError("skill_conflict");
        const actualHead = await this.head().catch(() => undefined);
        if (actualHead && actualHead !== staged.sha && types.every(type => type === "FORBIDDEN" || type === "UNPROCESSABLE"))
          throw new SkillError(actualHead === head ? "skill_mode_publish_denied" : "skill_conflict");
      }
      throw new SkillError("skill_mutation_uncertain");
    }
    return { id, revision, commit: staged.sha };
  }
}

export function createSkillRepository(access: RepositoryAccessContext) {
  return new GitHubSkillRepository({ owner: access.owner, repo: access.repo, repositoryId: access.repositoryId,
    branch: process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? "main" }, access.installationCredentialProvider);
}

export const skillFileInputSchema = z.array(z.object({ path: z.string().max(MAX_SKILL_PATH), contents: z.string().max(Math.ceil(MAX_SKILL_FILE_BYTES / 3) * 4), executable: z.boolean().optional() }).strict());
