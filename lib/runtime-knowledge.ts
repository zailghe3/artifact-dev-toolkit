import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import type { D1ProviderCredentialVault } from "./provider-credential-vault.ts";
import { GitHubKnowledgeRepository } from "./advisor-knowledge-repository.ts";
import { type RepositoryCredential } from "./github-app.ts";
import { GitHubWorkflowConnectionDefinitionRepository } from "./workflow-connection-definition-repository.ts";
import { providerConnectionDescriptor, resolveApiKeySnapshotCredential } from "./git-workflow-provider-connection-store.ts";
import { KnowledgeSearchIndex } from "./knowledge-search-index.ts";
import { embeddingSettings, knowledgeEmbedder } from "./knowledge-embeddings.ts";
import { assertNoSecrets } from "./artifact-repository.ts";

export function createRuntimeKnowledgeIndex(
  db: PostgresWorkflowDatabase, context: RunRepositoryContext, credential: RepositoryCredential,
  vault: D1ProviderCredentialVault, env: Record<string, string | undefined>, fetcher?: typeof fetch,
) {
  const source = new GitHubKnowledgeRepository(context, async () => credential);
  return new KnowledgeSearchIndex(db, context, source, async () => {
    const settings = embeddingSettings(env);
    if (!settings) return undefined;
    const connections = new GitHubWorkflowConnectionDefinitionRepository(path => {
      const url = new URL(`https://api.github.com/repos/${encodeURIComponent(context.owner)}/${encodeURIComponent(context.repository)}${path}`);
      url.searchParams.set("ref", context.branch);
      return fetch(url, { headers: { authorization: `Bearer ${credential.token}`, accept: "application/vnd.github+json",
        "user-agent": "artifact-dev-toolkit" }, redirect: "error", signal: AbortSignal.timeout(5_000) });
    });
    const record = await connections.getConnection(settings.connectionId);
    if (!record) throw new Error("embedding_connection_unavailable");
    const descriptor = providerConnectionDescriptor(record, true);
    if (!descriptor.capabilities.embeddings) throw new Error("embedding_connection_unsupported");
    const resolved = await resolveApiKeySnapshotCredential(settings.connectionId, descriptor, vault);
    return knowledgeEmbedder(settings, resolved, env, fetcher);
  }, () => {
    const settings = embeddingSettings(env);
    if (!settings) return null;
    const { connectionId, model, dimensions, batchSize, protocol } = settings;
    assertNoSecrets(`${connectionId}\n${model}`);
    return { connectionId, model, dimensions, batchSize, protocol };
  });
}
