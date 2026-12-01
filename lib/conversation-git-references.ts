import type { GitReference, GitReferences, ReferenceOption } from "../adt-runtime/src/conversation-reference-contract.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { getArtifacts } from "./artifacts.ts";
import { artifactReadDiagnostic, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError, createArtifactRepository, getArtifactRepositoryBackend } from "./artifact-repository.ts";
import { createKnowledgeRepository } from "./advisor-knowledge-services.ts";
import { createWorkflowDefinitionRepository } from "./workflow-services.ts";
import { GitHubDefinitionFailure } from "./github-definition-response.ts";

function bounded(text: string, max: number) {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= max) return text;
  let end = max;
  while ((encoded[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.slice(0, end));
}

export function isGitReference(reference: { kind: string }): reference is GitReference {
  return ["agent", "workflow", "artifact", "knowledge"].includes(reference.kind);
}

async function currentArtifacts(access: RepositoryAccessContext, references: GitReference[]) {
  if (references.some(reference => reference.kind === "artifact") && getArtifactRepositoryBackend() === "github")
    return createArtifactRepository(access).loadCatalogue();
}

function historicalReferenceReadFailure(error: unknown) {
  const evidence = error instanceof GitHubDefinitionFailure ? error.executionEvidence :
    error instanceof ArtifactRepositoryContentError || error instanceof ArtifactRepositoryUnavailableError ? artifactReadDiagnostic(error) : undefined;
  const code = "conversation_historical_reference_unavailable";
  if (!evidence || evidence.upstreamStatus === 401 || evidence.upstreamStatus === 403 || evidence.upstreamStatus === 404)
    return new Error(code);
  return new GitHubDefinitionFailure(code, evidence.cause, false, evidence.upstreamStatus);
}

/** Check the resource in the currently authorised repository. Its historical body stays in Runtime. */
export async function authorizeHistoricalGitReferences(access: RepositoryAccessContext, references: GitReference[]) {
  if (!references.length) return;
  const definitions = createWorkflowDefinitionRepository(access);
  const artifacts = await currentArtifacts(access, references).catch(error => { throw historicalReferenceReadFailure(error); });
  const unique = new Map(references.map(reference => [`${reference.kind}:${reference.id}`, reference]));
  await Promise.all(Array.from(unique.values(), async ({ kind, id }) => {
    const resource = await (async () => {
      switch (kind) {
        case "artifact": return artifacts?.artifacts.some(value => value.id === id);
        case "knowledge": return createKnowledgeRepository(access).read(id);
        case "agent": return definitions.getAgent(id);
        case "workflow": return definitions.getWorkflow(id);
      }
    })().catch(error => { throw historicalReferenceReadFailure(error); });
    if (!resource) throw new Error("conversation_historical_reference_unavailable");
  }));
}

export async function resolveGitReferences(access: RepositoryAccessContext, references: GitReference[]): Promise<GitReferences> {
  if (!references.length) return [];
  const repository = createWorkflowDefinitionRepository(access);
  const artifacts = await currentArtifacts(access, references);
  return Promise.all(references.map(async reference => {
    const source = await (async () => {
      if (reference.kind === "artifact") {
        const value = artifacts?.artifacts.find(item => item.id === reference.id);
        return value && artifacts && { revision: artifacts.fileShas[reference.id], label: value.title, text: value.body };
      }
      if (reference.kind === "knowledge") {
        const value = await createKnowledgeRepository(access).read(reference.id);
        return value && { revision: value.fileSha, label: value.metadata.title, text: value.body };
      }
      const value = reference.kind === "agent" ? await repository.getAgent(reference.id) : await repository.getWorkflow(reference.id);
      return value && { revision: value.fileSha, label: value.definition.name, text: value.definition.description };
    })();
    if (!source?.revision || reference.revision && source.revision !== reference.revision)
      throw new Error("conversation_reference_unavailable");
    const text = bounded(source.text, 16_384);
    return { reference, revision: source.revision, label: bounded(source.label, 160), text, shortened: text !== source.text };
  }));
}

export async function searchGitReferences(access: RepositoryAccessContext, kind: GitReference["kind"], query: string): Promise<ReferenceOption[]> {
  const matches = (id: string, label: string) => (id + " " + label).toLowerCase().includes(query.toLowerCase());
  if (kind === "artifact") return (await getArtifacts(access)).filter(item => matches(item.id, item.title)).slice(0, 20)
    .map(item => ({ label: item.title, reference: { kind, id: item.id } }));
  if (kind === "knowledge") {
    const found = await createKnowledgeRepository(access).search({ query, limit: 20 }) as
      { results: Array<{ metadata: { id: string; title: string }; fileSha: string; excerpt: string }> };
    return found.results.map(item => ({ label: item.metadata.title, excerpt: item.excerpt,
      reference: { kind, id: item.metadata.id, revision: item.fileSha } }));
  }
  const repository = createWorkflowDefinitionRepository(access);
  const values = kind === "agent" ? await repository.listAgents() : await repository.listWorkflows();
  return values.filter(item => matches(item.definition.id, item.definition.name)).slice(0, 20)
    .map(item => ({ label: item.definition.name, reference: { kind, id: item.definition.id, revision: item.fileSha } }));
}
