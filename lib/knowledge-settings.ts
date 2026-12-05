import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { embeddingConfigurationSchema, knowledgeSettingsRecordSchema, type EmbeddingConfiguration,
  type KnowledgeSettingsInput } from "../adt-runtime/src/knowledge-search-contract.ts";
import { assertNoSecrets } from "./artifact-repository.ts";

type Environment = Record<string, string | undefined>;

function legacyEmbeddingSettings(env: Record<string, string | undefined>) {
  const { ADT_RUNTIME_EMBEDDING_CONNECTION: connectionId, ADT_RUNTIME_EMBEDDING_MODEL: model,
    ADT_RUNTIME_EMBEDDING_DIMENSIONS: dimensions, ADT_RUNTIME_EMBEDDING_PROTOCOL: protocol } = env;
  if ([connectionId, model, dimensions, protocol].every(value => value === undefined)) return null;
  return embeddingConfigurationSchema.parse({ connectionId, model, dimensions: Number(dimensions), protocol: protocol ?? "native" });
}

export async function readKnowledgeSettings(db: PostgresWorkflowDatabase, repositoryId: number, env: Environment) {
  const read = () => db.prepare(`SELECT settings,enabled,revision,migration_invalid AS "migrationInvalid"
    FROM knowledge_embedding_settings WHERE repository_id=?`).bind(repositoryId)
    .first<{ settings: string | null; enabled: boolean; revision: number; migrationInvalid: boolean }>();
  let row = await read();
  if (!row) {
    let settings: EmbeddingConfiguration | null = null, migrationInvalid = false;
    try {
      settings = legacyEmbeddingSettings(env);
      if (settings) assertNoSecrets(`${settings.connectionId}\n${settings.model}`);
    } catch {
      settings = null;
      migrationInvalid = true;
    }
    await db.prepare(`INSERT INTO knowledge_embedding_settings (repository_id,settings,enabled,migration_invalid)
      VALUES (?,?::jsonb,?,?) ON CONFLICT (repository_id) DO NOTHING`)
      .bind(repositoryId, settings === null ? null : JSON.stringify(settings), settings !== null, migrationInvalid).run();
    row = await read();
  }
  if (!row) throw new Error("knowledge_settings_unavailable");
  return knowledgeSettingsRecordSchema.parse({ ...row, settings: row.settings === null ? null : JSON.parse(row.settings) });
}

export async function saveKnowledgeSettings(db: PostgresWorkflowDatabase, repositoryId: number, input: KnowledgeSettingsInput,
  revision: number, actorId: number, authorize: (database: PostgresWorkflowDatabase) => Promise<boolean>) {
  return db.transaction(async tx => {
    if (!await authorize(tx)) throw new Error("permission_denied");
    const settings = input.settings && embeddingConfigurationSchema.parse(input.settings);
    if (settings) assertNoSecrets(`${settings.connectionId}\n${settings.model}`);
    const result = await tx.prepare(`UPDATE knowledge_embedding_settings SET settings=?::jsonb,enabled=?,
      revision=revision+1,migration_invalid=false,updated_by=?,updated_at=now()
      WHERE repository_id=? AND revision=? RETURNING revision`)
      .bind(settings === null ? null : JSON.stringify(settings), input.enabled, actorId, repositoryId, revision).first<number>("revision");
    if (!result) throw new Error("knowledge_settings_conflict");
    return { settings, enabled: input.enabled, revision: result, migrationInvalid: false };
  });
}
