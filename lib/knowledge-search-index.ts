import { randomUUID } from "node:crypto";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import { agentDigest } from "./agent-journal.ts";
import { assertNoSecrets } from "./artifact-repository.ts";
import type { GitHubKnowledgeRepository } from "./advisor-knowledge-repository.ts";
import { knowledgeCandidates, knowledgeExcerpt, knowledgePage, searchKnowledge, type KnowledgeEntry, type KnowledgeQuery } from "./advisor-knowledge.ts";
import { KNOWLEDGE_CHUNK_VERSION, classifyKnowledgeFailure, knowledgeExecutionEvidence, knowledgeFailureSchema,type KnowledgeFailure,type KnowledgeIndexStatus } from "../adt-runtime/src/knowledge-search-contract.ts";
import type { KnowledgeEmbedder } from "./knowledge-embeddings.ts";

function storedFailure(raw:unknown){
 try{return knowledgeFailureSchema.safeParse(typeof raw==="string"?JSON.parse(raw):raw).data}catch{return undefined}
}
type KnowledgeSource = Pick<GitHubKnowledgeRepository, "read" | "search" | "snapshot" | "revision">;
type VectorState = "usable" | Extract<KnowledgeIndexStatus["semantic"], `pgvector_${string}`>;
type Chunk = { hash: string; position: number; content: string };

export function knowledgeChunks(entry: KnowledgeEntry): Chunk[] {
  const prefix = [entry.metadata.title, entry.metadata.id, ...entry.metadata.tags].join(" ");
  let heading = "";
  const chunks = new Map<string, Chunk>();
  for (const paragraph of entry.body.split(/\n\s*\n/)) {
    const firstLine = paragraph.split("\n", 1)[0];
    if (/^#{1,6} /.test(firstLine)) heading = firstLine.slice(0, 160);
    const characters = Array.from(paragraph.trim());
    for (let start = 0; start < characters.length; start += 1_200) {
      const content = [prefix, heading, characters.slice(start, start + 1_200).join("")].filter(Boolean).join("\n");
      const hash = agentDigest(content);
      if (!chunks.has(hash)) chunks.set(hash, { hash, content, position: chunks.size });
      // One published entry is bounded independently of how many Markdown fragments it contains.
      if (chunks.size >= 64) return [...chunks.values()];
    }
  }
  return [...chunks.values()];
}

function knowledgeIndexScope(context: RunRepositoryContext) {
  return agentDigest([context.repositoryId, context.installationId, context.owner.toLowerCase(),
    context.repository.toLowerCase(), context.branch, context.root]);
}

type EmbeddingState = { configuration: KnowledgeIndexStatus["configuration"]; enabled: boolean; invalid: boolean };

export class KnowledgeSearchIndex {
  private readonly scope: string;
  private readonly db: PostgresWorkflowDatabase;
  private readonly source: KnowledgeSource;
  private readonly resolveEmbedder: () => Promise<KnowledgeEmbedder | undefined>;
  private readonly settings?: () => Promise<EmbeddingState>;

  constructor(db: PostgresWorkflowDatabase, context: RunRepositoryContext, source: KnowledgeSource,
    resolveEmbedder: () => Promise<KnowledgeEmbedder | undefined>, settings?: () => Promise<EmbeddingState>) {
    this.db = db;
    this.source = source;
    this.resolveEmbedder = resolveEmbedder;
    this.settings = settings;
    this.scope = knowledgeIndexScope(context);
  }

  async sync(rebuild = false) {
    const { results: cached } = await this.db.prepare(`SELECT h.revision,d.document FROM knowledge_search_heads h
      LEFT JOIN knowledge_search_documents d USING (repository_scope) WHERE h.repository_scope=?`)
      .bind(this.scope).all<{ revision: string; document: string | null }>();
    const entries = new Map<string, KnowledgeEntry>();
    for (const row of cached) {
      if (!row.document) continue;
      const entry = JSON.parse(row.document) as KnowledgeEntry;
      entries.set(entry.path, entry);
    }
    const previousRevision = cached[0]?.revision;
    const snapshot = await this.source.snapshot(entries);
    if (!rebuild && snapshot.revision === previousRevision) return snapshot;
    await this.db.transaction(async db => {
      const previous = await db.prepare("SELECT revision FROM knowledge_search_heads WHERE repository_scope=?")
        .bind(this.scope).first<string>("revision");
      if (!rebuild && previous === snapshot.revision) return;
      if ((previous ?? undefined) !== previousRevision) throw new Error("knowledge_index_head_changed");
      const ids = snapshot.documents.map(({ metadata }) => metadata.id);
      await db.prepare(`INSERT INTO knowledge_search_heads(repository_scope,revision,invalid_count) VALUES (?,?,?)
        ON CONFLICT (repository_scope) DO UPDATE SET revision=EXCLUDED.revision,
          invalid_count=EXCLUDED.invalid_count,indexed_at=now()`).bind(this.scope, snapshot.revision, snapshot.invalidCount).run();
      await db.prepare("DELETE FROM knowledge_search_documents WHERE repository_scope=? AND NOT (knowledge_id=ANY(?::text[]))")
        .bind(this.scope, ids).run();
      for (const entry of snapshot.documents) {
        if (!rebuild && entries.get(entry.path)?.fileSha === entry.fileSha) continue;
        const id = entry.metadata.id;
        await db.prepare(`INSERT INTO knowledge_search_documents(repository_scope,knowledge_id,file_sha,document)
          VALUES (?,?,?,?::jsonb) ON CONFLICT (repository_scope,knowledge_id)
          DO UPDATE SET file_sha=EXCLUDED.file_sha,document=EXCLUDED.document`)
          .bind(this.scope, id, entry.fileSha, JSON.stringify(entry)).run();
        const chunks = knowledgeChunks(entry);
        await db.prepare(`DELETE FROM knowledge_search_chunks
          WHERE repository_scope=? AND knowledge_id=? AND NOT (content_hash=ANY(?::text[]))`)
          .bind(this.scope, id, chunks.map(chunk => chunk.hash)).run();
        await db.prepare(`INSERT INTO knowledge_search_chunks(repository_scope,knowledge_id,content_hash,chunk_position,content)
          SELECT ?,?,x.hash,x.position,x.content
          FROM jsonb_to_recordset(?::jsonb) AS x(hash text,position integer,content text)
          ON CONFLICT (repository_scope,knowledge_id,content_hash) DO UPDATE SET chunk_position=EXCLUDED.chunk_position`)
          .bind(this.scope, id, JSON.stringify(chunks)).run();
      }
    });
    return snapshot;
  }

  /** Optional derived schema. The required migration ledger never records skipped extension DDL. */
  private async vectorState(initialize: boolean): Promise<{ state: VectorState; initialized: boolean }> {
    const capability = await this.db.prepare(`SELECT EXISTS (
      SELECT 1 FROM pg_available_extensions WHERE name='vector'
    ) AS available, EXISTS (SELECT 1 FROM pg_extension WHERE extname='vector') AS installed, EXISTS (
      SELECT 1 FROM pg_extension x JOIN pg_namespace n ON n.oid=x.extnamespace
      WHERE x.extname='vector' AND n.nspname='public' AND has_schema_privilege(n.oid,'USAGE')
        AND has_type_privilege(to_regtype('public.vector'),'USAGE')
        AND has_function_privilege(to_regprocedure('public.vector_dims(public.vector)'),'EXECUTE')
        AND has_function_privilege(to_regprocedure('public.cosine_distance(public.vector,public.vector)'),'EXECUTE')
    ) AS accessible,EXISTS (
      SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('adt_runtime.knowledge_embeddings')
        AND attname='embedding' AND atttypid=to_regtype('public.vector') AND NOT attisdropped
    ) AS initialized`)
      .first<{ available: boolean; installed: boolean; accessible: boolean; initialized: boolean }>();
    if (!capability?.available) return { state: "pgvector_binaries_missing", initialized: false };
    if (!capability.installed) return { state: "pgvector_disabled", initialized: false };
    if (!capability.accessible) return { state: "pgvector_inaccessible", initialized: false };
    if (!capability.initialized && initialize) {
      await this.db.transaction(async db => {
        await db.prepare("SELECT pg_advisory_xact_lock(hashtext('adt_runtime.knowledge_embeddings'))").run();
        // Extension removal can remove the vector column. Restore the disposable projection as a unit.
        const rebuild = await db.prepare(`SELECT to_regclass('adt_runtime.knowledge_embeddings') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('adt_runtime.knowledge_embeddings')
            AND attname='embedding' AND NOT attisdropped) AS rebuild`).first<boolean>("rebuild");
        if (rebuild) await db.prepare("DROP TABLE knowledge_embeddings").run();
        await db.prepare(`CREATE TABLE IF NOT EXISTS knowledge_embeddings (
        repository_scope text NOT NULL,
        knowledge_id text NOT NULL,
        content_hash text NOT NULL,
        embedding_key text NOT NULL,
        provider text NOT NULL,
        model text NOT NULL,
        dimensions integer NOT NULL,
        chunk_version integer NOT NULL,
        embedding public.vector,
        status text NOT NULL CHECK (status IN ('indexing','ready','failed')),
        last_failure jsonb,
        claim_id text,
        next_attempt_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (repository_scope,knowledge_id,content_hash,embedding_key),
        FOREIGN KEY (repository_scope,knowledge_id,content_hash) REFERENCES knowledge_search_chunks ON DELETE CASCADE,
        CHECK (embedding IS NULL OR public.vector_dims(embedding)=dimensions)
        )`).run();
      });
    }
    return { state: "usable", initialized: capability.initialized || initialize };
  }

  private async indexBatch(embedder: KnowledgeEmbedder, rebuild = false) {
    const claim = randomUUID();
    const { results: chunks } = await this.db.transaction(async db => {
      if (embedder.current && !await embedder.current(db)) return { results: [] };
      if (rebuild) await db.prepare("DELETE FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=?")
        .bind(this.scope, embedder.key).run();
      return db.prepare(`INSERT INTO knowledge_embeddings
        (repository_scope,knowledge_id,content_hash,embedding_key,provider,model,dimensions,chunk_version,status,claim_id,next_attempt_at)
        SELECT c.repository_scope,c.knowledge_id,c.content_hash,?,?,?,?,?,'indexing',?,now()+interval '45 seconds'
        FROM knowledge_search_chunks c LEFT JOIN knowledge_embeddings e
          ON e.repository_scope=c.repository_scope AND e.knowledge_id=c.knowledge_id AND e.content_hash=c.content_hash
          AND e.embedding_key=?
        WHERE c.repository_scope=? AND (e.status IS NULL OR (e.status<>'ready' AND e.next_attempt_at<=now()))
        ORDER BY c.knowledge_id,c.chunk_position,c.content_hash LIMIT ?
        ON CONFLICT (repository_scope,knowledge_id,content_hash,embedding_key) DO UPDATE SET
          status='indexing',claim_id=EXCLUDED.claim_id,next_attempt_at=EXCLUDED.next_attempt_at,updated_at=now()
        WHERE knowledge_embeddings.status<>'ready' AND knowledge_embeddings.next_attempt_at<=now()
        RETURNING knowledge_id,content_hash,(SELECT c.content FROM knowledge_search_chunks c
          WHERE c.repository_scope=knowledge_embeddings.repository_scope AND c.knowledge_id=knowledge_embeddings.knowledge_id
          AND c.content_hash=knowledge_embeddings.content_hash) AS content`)
        .bind(embedder.key, embedder.provider, embedder.model, embedder.dimensions, KNOWLEDGE_CHUNK_VERSION,
          claim, embedder.key, this.scope, embedder.batchSize)
        .all<{ knowledge_id: string; content_hash: string; content: string }>();
    });
    if (!chunks.length) return;
    let stage: KnowledgeFailure["stage"]="secret_check";
    try {
      for (const chunk of chunks) assertNoSecrets(chunk.content);
      stage="embedding";
      const vectors = await embedder.embed(chunks.map(chunk => chunk.content));
      stage="index_write";
      await this.db.transaction(async db => {
        if (embedder.current && !await embedder.current(db)) {
          await db.prepare("DELETE FROM knowledge_embeddings WHERE repository_scope=? AND claim_id=?")
            .bind(this.scope, claim).run();
          return;
        }
        await db.batch(chunks.map((chunk, index) => db.prepare(`UPDATE knowledge_embeddings SET
        status='ready',embedding=?::public.vector,claim_id=NULL,updated_at=now()
        WHERE repository_scope=? AND knowledge_id=? AND content_hash=? AND embedding_key=? AND claim_id=?`)
        .bind(JSON.stringify(vectors[index]), this.scope, chunk.knowledge_id, chunk.content_hash, embedder.key, claim)));
      });
    } catch(error) {
      const failure=classifyKnowledgeFailure(error,stage,stage==="index_write"?"knowledge_index_write_failed":
        stage==="secret_check"?"query_rejected_by_secret_safety":"embedding_request_failed");
      try{await this.db.prepare(`UPDATE knowledge_embeddings SET status='failed',claim_id=NULL,last_failure=?::jsonb,
        next_attempt_at=now()+interval '30 seconds',updated_at=now() WHERE repository_scope=? AND claim_id=?`)
        .bind(JSON.stringify(failure),this.scope,claim).run();}
      catch(error){return {...failure,secondaryCause:classifyKnowledgeFailure(error,"index_write","knowledge_index_recovery_failed").cause}}
      return failure;
    }
  }

  private async counts(key?: string) {
    const counts = await this.db.prepare(`SELECT
      (SELECT count(*) FROM knowledge_search_documents WHERE repository_scope=?) AS documents,
      (SELECT count(*) FROM knowledge_search_chunks WHERE repository_scope=?) AS chunks
      ${key ? `, (SELECT count(*) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND status='ready') AS embedded,
        (SELECT count(*) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND status='failed') AS failed,
        (SELECT count(*) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND status='indexing' AND next_attempt_at>now()) AS indexing,
        (SELECT last_failure FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND last_failure IS NOT NULL
          ORDER BY updated_at DESC,knowledge_id,content_hash LIMIT 1) AS last_failure,
        (SELECT min(next_attempt_at) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=?
          AND status<>'ready' AND next_attempt_at>now()) AS retry_at` : ""}`)
      .bind(this.scope, this.scope, ...(key ? [this.scope, key, this.scope, key, this.scope, key, this.scope, key, this.scope, key] : []))
      .first<{ documents: number; chunks: number; embedded?: number; failed?: number; indexing?: number; retry_at?: string; last_failure?: unknown }>();
    return { documents: counts?.documents ?? 0, chunks: counts?.chunks ?? 0, embedded: counts?.embedded ?? 0,
      failed: counts?.failed ?? 0, indexing: counts?.indexing ?? 0,
      lastIndexFailure: storedFailure(counts?.last_failure),
      retryAt: counts?.retry_at ? new Date(counts.retry_at).toISOString() : null };
  }

  private async semantic(revision: string | null, action: "status" | "refresh" | "rebuild"):
    Promise<{ status: KnowledgeIndexStatus; embedder?: KnowledgeEmbedder }> {
    const indexedRevision = await this.db.prepare("SELECT revision FROM knowledge_search_heads WHERE repository_scope=?")
      .bind(this.scope).first<string>("revision");
    const base = { revision, indexedRevision: indexedRevision ?? null, lexical: "available" as const };
    let configuration: KnowledgeIndexStatus["configuration"] = null;
    let failure: KnowledgeFailure | undefined;
    let vector: Awaited<ReturnType<KnowledgeSearchIndex["vectorState"]>>;
    try {
      const state = await this.settings?.();
      if (state) {
        configuration = state.configuration;
        if (state.invalid) throw new Error("embedding_configuration_invalid");
        if (!state.enabled) return { status: {
          ...base, ...await this.counts(), configuration, semantic: "embedding_disabled" as const,
        }, embedder: undefined };
      }
    } catch (error) {
      failure = classifyKnowledgeFailure(error, "embedding_configuration", "embedding_configuration_invalid");
      return { status: {
        ...base, ...await this.counts(), configuration, semantic: "embedding_unavailable" as const, failure,
      }, embedder: undefined };
    }
    try { vector = await this.vectorState(action !== "status"); }
    catch (error) { vector = { state: "pgvector_inaccessible", initialized: false };
     failure=classifyKnowledgeFailure(error,"vector_readiness","knowledge_index_query_failed"); }
    if (vector.state !== "usable") {
      return { status: { ...base, ...await this.counts(), configuration, semantic: vector.state,...(failure?{failure}:{}) }, embedder: undefined };
    }
    let embedder: KnowledgeEmbedder | undefined;
    let mode: KnowledgeIndexStatus["semantic"] = "embedding_unavailable";
    try {
      if (!(embedder = await this.resolveEmbedder())) mode = "embedding_not_configured";
      else {
        if (configuration) configuration = { ...configuration, provider: embedder.provider };
        if(action!=="status")failure=await this.indexBatch(embedder, action === "rebuild");
        if (embedder.current && !await embedder.current(this.db)) {
          return { status: { ...base, ...await this.counts(), configuration, semantic: "index_incomplete" as const }, embedder: undefined };
        }
        const counts = await this.counts(vector.initialized ? embedder.key : undefined);
        mode = failure || counts.failed > 0 ? "embedding_unavailable"
          : vector.initialized && revision && revision === indexedRevision && counts.chunks === counts.embedded ? "ready" : "index_incomplete";
        if(!failure&&counts.failed>0)failure=counts.lastIndexFailure;
        return { status: { ...base, ...counts, configuration, semantic: mode,...(failure?{failure}:{}) }, embedder: mode === "ready" && counts.embedded ? embedder : undefined };
      }
    } catch(error) {
      mode = embedder ? "pgvector_inaccessible" : "embedding_unavailable";
      failure=classifyKnowledgeFailure(error,embedder?"index_write":"embedding_configuration",embedder?"knowledge_index_write_failed":"embedding_configuration_invalid");
    }
    return { status: { ...base, ...await this.counts(), configuration, semantic: mode,...(failure?{failure}:{}) }, embedder: undefined };
  }

  async manage(action: "status" | "refresh" | "rebuild"): Promise<KnowledgeIndexStatus> {
    if (action !== "status") return (await this.semantic((await this.sync(action === "rebuild")).revision, action)).status;
    let revision: string | null = null, revisionFailure: KnowledgeFailure | undefined;
    try { revision = await this.source.revision(); }
    catch (error) { revisionFailure = classifyKnowledgeFailure(error, "repository", "knowledge_repository_read_failed"); }
    const { status } = await this.semantic(revision, action);
    if (!revisionFailure) return status;
    const secondaryCause = revisionFailure.secondaryCause ?? status.failure?.cause;
    return { ...status, failure: { ...revisionFailure, ...(secondaryCause ? { secondaryCause } : {}) } };
  }

  read(id: string) { return this.source.read(id); }

  async search(query: KnowledgeQuery, includeDiagnostics = false) {
    if (query.id) return this.source.search(query, includeDiagnostics);
    let snapshot: Awaited<ReturnType<KnowledgeSearchIndex["sync"]>>;
    try {
      snapshot = await this.sync();
    } catch(error) {
      const failure=classifyKnowledgeFailure(error,"refresh","knowledge_index_refresh_failed");
      try {
        return { ...await this.source.search(query), retrieval: { mode: "lexical", semantic: "index_unavailable", reason: "index_refresh_failed", failure } };
      } catch(fallbackError) {
        const primary=knowledgeExecutionEvidence(failure);
        const secondary=classifyKnowledgeFailure(fallbackError,"repository","knowledge_repository_read_failed");
        throw Object.assign(new Error("knowledge_unavailable"),{
          executionEvidence:{...primary,secondaryCause:primary.secondaryCause??secondary.cause},
        });
      }
    }
    let failure:KnowledgeFailure|undefined;
    try {
      const text = query.query?.trim() ?? "";
      const indexed = await this.semantic(snapshot.revision, "status");
      let vector: string | undefined;
      let reason: string | undefined;
      failure=indexed.status.failure;
      let mode = indexed.status.semantic;
      if (text && indexed.embedder) {
        try {
          reason = "query_rejected_by_secret_safety";
          assertNoSecrets(text);
          reason = "embedding_request_failed";
          const [embedding] = await indexed.embedder.embed([text]);
          if (!indexed.embedder.current || await indexed.embedder.current(this.db)) vector = JSON.stringify(embedding);
          else mode = "index_incomplete";
          reason = undefined;
        } catch(error) {
          mode = "embedding_unavailable";
          failure=classifyKnowledgeFailure(error,reason==="query_rejected_by_secret_safety"?"secret_check":"embedding",
            reason==="query_rejected_by_secret_safety"?"query_rejected_by_secret_safety":"embedding_request_failed");
        }
      }
      const ranked = await this.ranked(query, snapshot.revision, snapshot.documents, text, vector,
        vector ? indexed.embedder!.key : undefined);
      return { ...ranked, revision: snapshot.revision, invalidCount: snapshot.invalidCount,
        retrieval: { mode: vector ? "hybrid" : "lexical", semantic: mode, ...(reason ? { reason } : {}),...(failure?{failure}:{}) } };
    } catch(error) {
      const queryFailure=classifyKnowledgeFailure(error,"query","knowledge_index_query_failed");
      return { ...searchKnowledge(snapshot.documents, query), revision: snapshot.revision, invalidCount: snapshot.invalidCount,
        retrieval: { mode: "lexical", semantic: "index_unavailable", reason: "index_query_failed",
          failure:failure?{...failure,secondaryCause:failure.secondaryCause??queryFailure.cause}:queryFailure } };
    }
  }

  private async ranked(query: KnowledgeQuery, revision: string, documents: KnowledgeEntry[], text: string, vector?: string, key?: string) {
    const candidates = new Map(knowledgeCandidates(documents, query).map(entry => [entry.metadata.id, entry]));
    if (!candidates.size) return knowledgePage([], query);

    const { results } = await this.db.prepare(`WITH query AS (
      SELECT websearch_to_tsquery('simple',?) AS terms,?::text AS text ${vector ? ",?::public.vector AS embedding,?::text AS model_key" : ""}
    ), matches AS (
      SELECT d.knowledge_id,d.file_sha,c.content,
        d.knowledge_id=lower(q.text) AS exact,ts_rank_cd(c.searchable,q.terms,32) AS lexical,
        ${vector ? "1-(e.embedding OPERATOR(public.<=>) q.embedding)" : "NULL::double precision"} AS similarity
      FROM knowledge_search_heads h JOIN knowledge_search_documents d USING (repository_scope)
      JOIN knowledge_search_chunks c USING (repository_scope,knowledge_id) CROSS JOIN query q
      ${vector ? `LEFT JOIN knowledge_embeddings e ON e.repository_scope=c.repository_scope AND e.knowledge_id=c.knowledge_id
        AND e.content_hash=c.content_hash AND e.embedding_key=q.model_key AND e.status='ready'` : ""}
      WHERE h.repository_scope=? AND h.revision=? AND d.knowledge_id=ANY(?::text[])
    ), best AS (
      SELECT DISTINCT ON (knowledge_id) *,lexical+GREATEST(0,COALESCE(similarity,0))/2 AS score
      FROM matches CROSS JOIN query q WHERE q.text='' OR exact OR lexical>0 OR similarity>=0.20
      ORDER BY knowledge_id,exact DESC,score DESC,content
    ) SELECT knowledge_id,file_sha,left(content,480) AS excerpt,score,lexical,similarity FROM best`)
      .bind(text, text, ...(vector ? [vector, key] : []), this.scope, revision, [...candidates.keys()])
      .all<{ knowledge_id: string; file_sha: string; score: number; excerpt: string; lexical: number; similarity: number | null }>();
    const current = await this.db.prepare("SELECT revision FROM knowledge_search_heads WHERE repository_scope=?")
      .bind(this.scope).first<string>("revision");
    if (current !== revision) throw new Error("knowledge_index_head_changed");

    const matches = results.map(row => {
      const entry = candidates.get(row.knowledge_id);
      if (!entry || entry.fileSha !== row.file_sha) throw new Error("knowledge_index_head_changed");
      return { ...knowledgeExcerpt(entry, query, row.excerpt), score: row.score, scores: { lexical: row.lexical, semantic: row.similarity } };
    });
    return knowledgePage(matches, query);
  }
}
