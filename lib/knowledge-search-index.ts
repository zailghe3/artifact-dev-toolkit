import { randomUUID } from "node:crypto";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import { agentDigest } from "./agent-journal.ts";
import { assertNoSecrets } from "./artifact-repository.ts";
import type { GitHubKnowledgeRepository } from "./advisor-knowledge-repository.ts";
import { knowledgeApplicability, searchKnowledge, type KnowledgeEntry, type KnowledgeQuery } from "./advisor-knowledge.ts";
import { KNOWLEDGE_CHUNK_VERSION } from "../adt-runtime/src/knowledge-search-contract.ts";
import type { KnowledgeEmbedder } from "./knowledge-embeddings.ts";

type KnowledgeSource = Pick<GitHubKnowledgeRepository, "read" | "search" | "snapshot">;
type IndexStatus = {
  revision: string;
  documents: number;
  chunks: number;
  embedded: number;
  failed: number;
  semantic: "ready" | "pgvector_unavailable" | "embedding_not_configured" | "embedding_unavailable" | "index_incomplete";
};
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

export class KnowledgeSearchIndex {
  private readonly scope: string;
  private readonly db: PostgresWorkflowDatabase;
  private readonly source: KnowledgeSource;
  private readonly resolveEmbedder: () => Promise<KnowledgeEmbedder | undefined>;

  constructor(db: PostgresWorkflowDatabase, context: RunRepositoryContext, source: KnowledgeSource,
    resolveEmbedder: () => Promise<KnowledgeEmbedder | undefined>) {
    this.db = db;
    this.source = source;
    this.resolveEmbedder = resolveEmbedder;
    this.scope = agentDigest([context.repositoryId, context.installationId, context.owner.toLowerCase(),
      context.repository.toLowerCase(), context.branch, context.root]);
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
  private async vectorAvailable() {
    const capability = await this.db.prepare(`SELECT EXISTS (
      SELECT 1 FROM pg_extension x JOIN pg_namespace n ON n.oid=x.extnamespace
      WHERE x.extname='vector' AND n.nspname='public' AND has_schema_privilege(n.oid,'USAGE')
    ) AS installed,EXISTS (
      SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('adt_runtime.knowledge_embeddings')
        AND attname='embedding' AND atttypid=to_regtype('public.vector') AND NOT attisdropped
    ) AS initialized`)
      .first<{ installed: boolean; initialized: boolean }>();
    if (!capability?.installed) return false;
    if (!capability.initialized) {
      await this.db.transaction(async db => {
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
        claim_id text,
        next_attempt_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (repository_scope,knowledge_id,content_hash,embedding_key),
        FOREIGN KEY (repository_scope,knowledge_id,content_hash) REFERENCES knowledge_search_chunks ON DELETE CASCADE,
        CHECK (embedding IS NULL OR public.vector_dims(embedding)=dimensions)
        )`).run();
      });
    }
    return true;
  }

  private async indexBatch(embedder: KnowledgeEmbedder) {
    const claim = randomUUID();
    const { results: chunks } = await this.db.transaction(async db => {
      await db.prepare(`DELETE FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key<>?
        AND (status<>'indexing' OR next_attempt_at<=now())`).bind(this.scope, embedder.key).run();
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
    if (!chunks.length) return true;
    try {
      for (const chunk of chunks) assertNoSecrets(chunk.content);
      const vectors = await embedder.embed(chunks.map(chunk => chunk.content));
      await this.db.batch(chunks.map((chunk, index) => this.db.prepare(`UPDATE knowledge_embeddings SET
        status='ready',embedding=?::public.vector,claim_id=NULL,updated_at=now()
        WHERE repository_scope=? AND knowledge_id=? AND content_hash=? AND embedding_key=? AND claim_id=?`)
        .bind(JSON.stringify(vectors[index]), this.scope, chunk.knowledge_id, chunk.content_hash, embedder.key, claim)));
      return true;
    } catch {
      await this.db.prepare(`UPDATE knowledge_embeddings SET status='failed',claim_id=NULL,
        next_attempt_at=now()+interval '30 seconds',updated_at=now() WHERE repository_scope=? AND claim_id=?`)
        .bind(this.scope, claim).run();
      return false;
    }
  }

  private async counts(key?: string) {
    const counts = await this.db.prepare(`SELECT
      (SELECT count(*) FROM knowledge_search_documents WHERE repository_scope=?) AS documents,
      (SELECT count(*) FROM knowledge_search_chunks WHERE repository_scope=?) AS chunks
      ${key ? `,(SELECT count(*) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND status='ready') AS embedded,
        (SELECT count(*) FROM knowledge_embeddings WHERE repository_scope=? AND embedding_key=? AND status='failed') AS failed` : ""}`)
      .bind(this.scope, this.scope, ...(key ? [this.scope, key, this.scope, key] : []))
      .first<{ documents: number; chunks: number; embedded?: number; failed?: number }>();
    return { documents: counts?.documents ?? 0, chunks: counts?.chunks ?? 0, embedded: counts?.embedded ?? 0, failed: counts?.failed ?? 0 };
  }

  private async semantic(revision: string, action: "status" | "refresh" | "rebuild") {
    let embedder: KnowledgeEmbedder | undefined;
    let mode: IndexStatus["semantic"] = "embedding_unavailable";
    try {
      if (!await this.vectorAvailable()) mode = "pgvector_unavailable";
      else if (!(embedder = await this.resolveEmbedder())) mode = "embedding_not_configured";
      else {
        if (action === "rebuild") await this.db.prepare("DELETE FROM knowledge_embeddings WHERE repository_scope=?").bind(this.scope).run();
        const available = action === "status" || await this.indexBatch(embedder);
        const counts = await this.counts(embedder.key);
        mode = !available || counts.failed > 0 ? "embedding_unavailable"
          : counts.chunks === counts.embedded ? "ready" : "index_incomplete";
        return { status: { revision, ...counts, semantic: mode }, embedder: mode === "ready" && counts.embedded ? embedder : undefined };
      }
    } catch {
      // Unavailable optional schema, provider or vault does not interrupt lexical retrieval.
      mode = "embedding_unavailable";
    }
    return { status: { revision, ...await this.counts(), semantic: mode }, embedder: undefined };
  }

  async manage(action: "status" | "refresh" | "rebuild"): Promise<IndexStatus> {
    const { revision } = await this.sync(action === "rebuild");
    return (await this.semantic(revision, action)).status;
  }

  read(id: string) { return this.source.read(id); }

  async search(query: KnowledgeQuery) {
    if (query.id) return this.source.search(query);
    let snapshot: Awaited<ReturnType<KnowledgeSearchIndex["sync"]>>;
    try {
      snapshot = await this.sync();
    } catch {
      return { ...await this.source.search(query), retrieval: { mode: "lexical", semantic: "index_unavailable" } };
    }
    try {
      const text = query.query?.trim() ?? "";
      const indexed = await this.semantic(snapshot.revision, text ? "refresh" : "status");
      let vector: string | undefined;
      let mode = indexed.status.semantic;
      if (text && indexed.embedder) {
        try {
          assertNoSecrets(text);
          const [embedding] = await indexed.embedder.embed([text]);
          vector = JSON.stringify(embedding);
        } catch {
          mode = "embedding_unavailable";
        }
      }
      const ranked = await this.ranked(query, snapshot.revision, text, vector,
        vector ? indexed.embedder!.key : undefined);
      return { ...ranked, revision: snapshot.revision, invalidCount: snapshot.invalidCount,
        retrieval: { mode: vector ? "hybrid" : "lexical", semantic: mode } };
    } catch {
      return { ...searchKnowledge(snapshot.documents, query), revision: snapshot.revision, invalidCount: snapshot.invalidCount,
        retrieval: { mode: "lexical", semantic: "index_unavailable" } };
    }
  }

  private async ranked(query: KnowledgeQuery, revision: string, text: string, vector?: string, key?: string) {
    const { offset = 0, limit = 10 } = query;
    const metadata = "d.document->'metadata'";
    const values: unknown[] = [text, text, ...(vector ? [vector, key] : []), this.scope, revision];
    const where: string[] = [];
    if (query.status) {
      where.push(`${metadata}->>'status'=?`);
      values.push(query.status);
    } else where.push(`${metadata}->>'status'<>'superseded'`);
    if (query.type) {
      where.push(`${metadata}->>'type'=?`);
      values.push(query.type);
    }
    for (const [id, key] of [[query.workflowId, "workflowIds"], [query.agentId, "agentIds"]] as const) {
      if (id) {
        where.push(`jsonb_exists(${metadata}->'${key}',?)`);
        values.push(id);
      }
    }
    if (query.tags?.length) {
      where.push(`jsonb_exists_all(${metadata}->'tags',?::text[])`);
      values.push(query.tags);
    }

    const { results } = await this.db.prepare(`WITH query AS (
      SELECT websearch_to_tsquery('simple',?) AS terms,?::text AS text ${vector ? ",?::public.vector AS embedding,?::text AS model_key" : ""}
    ), matches AS (
      SELECT d.knowledge_id,d.file_sha,${metadata} AS metadata,d.document->>'path' AS path,c.content,
        d.knowledge_id=q.text AS exact,ts_rank_cd(c.searchable,q.terms,32) AS lexical,
        ${vector ? "1-(e.embedding OPERATOR(public.<=>) q.embedding)" : "NULL::double precision"} AS similarity
      FROM knowledge_search_heads h JOIN knowledge_search_documents d USING (repository_scope)
      JOIN knowledge_search_chunks c USING (repository_scope,knowledge_id) CROSS JOIN query q
      ${vector ? `LEFT JOIN knowledge_embeddings e USING (repository_scope,knowledge_id,content_hash)` : ""}
      WHERE h.repository_scope=? AND h.revision=? AND ${where.join(" AND ")}
        ${vector ? "AND (e.embedding_key=q.model_key OR e.embedding_key IS NULL)" : ""}
    ), best AS (
      SELECT DISTINCT ON (knowledge_id) *,lexical+GREATEST(0,COALESCE(similarity,0))/2 AS score
      FROM matches CROSS JOIN query q WHERE q.text='' OR exact OR lexical>0 OR similarity>=0.20
      ORDER BY knowledge_id,exact DESC,score DESC,content
    ) SELECT knowledge_id,file_sha,metadata,path,left(content,480) AS excerpt,lexical,similarity
      FROM best ORDER BY exact DESC,score DESC,knowledge_id LIMIT ? OFFSET ?`)
      .bind(...values, limit + 1, offset).all<{ knowledge_id: string; file_sha: string; metadata: string; path: string;
        excerpt: string; lexical: number; similarity: number | null }>();
    const current = await this.db.prepare("SELECT revision FROM knowledge_search_heads WHERE repository_scope=?")
      .bind(this.scope).first<string>("revision");
    if (current !== revision) throw new Error("knowledge_index_head_changed");

    const selected = results.slice(0, limit).map(row => {
      const metadata = JSON.parse(row.metadata) as KnowledgeEntry["metadata"];
      return { metadata, path: row.path, fileSha: row.file_sha, revision, excerpt: row.excerpt, applicability: knowledgeApplicability(metadata, query),
        scores: { lexical: row.lexical, semantic: row.similarity } };
    });
    selected.sort((a, b) => Number(b.applicability === "matching_revision") - Number(a.applicability === "matching_revision"));
    while (Buffer.byteLength(JSON.stringify(selected)) > 96_000) selected.pop();
    return { results: selected, nextOffset: selected.length < results.length ? offset + selected.length : null, untrusted: true };
  }
}
