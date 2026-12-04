import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { EmbeddingConfiguration } from "../adt-runtime/src/knowledge-search-contract.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import type { D1ProviderCredentialVault } from "./provider-credential-vault.ts";
import { GitHubKnowledgeRepository } from "./advisor-knowledge-repository.ts";
import { type RepositoryCredential } from "./github-app.ts";
import { GitHubWorkflowConnectionDefinitionRepository } from "./workflow-connection-definition-repository.ts";
import { providerConnectionDescriptor, resolveApiKeySnapshotCredential } from "./git-workflow-provider-connection-store.ts";
import { KnowledgeSearchIndex } from "./knowledge-search-index.ts";
import { knowledgeEmbedder } from "./knowledge-embeddings.ts";
import { readKnowledgeSettings } from "./knowledge-settings.ts";

type Environment = Record<string, string | undefined>;

export async function resolveKnowledgeEmbedder(
  context: RunRepositoryContext, credential: RepositoryCredential, vault: D1ProviderCredentialVault,
  env: Environment, settings: EmbeddingConfiguration, fetcher?: typeof fetch,
) {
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
}

export function createRuntimeKnowledgeIndex(
  db: PostgresWorkflowDatabase, context: RunRepositoryContext, credential: RepositoryCredential,
  vault: D1ProviderCredentialVault, env: Environment, fetcher?: typeof fetch,
) {
  const source = new GitHubKnowledgeRepository(context, async () => credential);
  const { repositoryId } = context;
  let current: ReturnType<typeof readKnowledgeSettings> | undefined;
  const settings = () => current ??= readKnowledgeSettings(db, repositoryId, env);
  return new KnowledgeSearchIndex(db, context, source, async () => {
    const record = await settings();
    if (record.migrationInvalid) throw new Error("embedding_configuration_invalid");
    if (!record.enabled || !record.settings) return undefined;
    const embedder = await resolveKnowledgeEmbedder(context, credential, vault, env, record.settings, fetcher);
    return { ...embedder, current: async database => (await database.prepare(
      "SELECT revision FROM knowledge_embedding_settings WHERE repository_id=? AND enabled")
      .bind(repositoryId).first<number>("revision")) === record.revision };
  }, async () => {
    const record = await settings();
    return {
      configuration: record.settings && { ...record.settings, batchSize: Number(env.ADT_RUNTIME_EMBEDDING_BATCH_SIZE ?? 4) },
      enabled: record.enabled, invalid: record.migrationInvalid,
    };
  });
}
