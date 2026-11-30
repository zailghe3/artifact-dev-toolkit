CREATE TABLE knowledge_search_heads (
  repository_scope text PRIMARY KEY,
  revision text NOT NULL,
  invalid_count integer NOT NULL DEFAULT 0,
  indexed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE knowledge_search_documents (
  repository_scope text NOT NULL REFERENCES knowledge_search_heads ON DELETE CASCADE,
  knowledge_id text NOT NULL,
  file_sha text NOT NULL,
  document jsonb NOT NULL,
  PRIMARY KEY (repository_scope, knowledge_id)
);

CREATE TABLE knowledge_search_chunks (
  repository_scope text NOT NULL,
  knowledge_id text NOT NULL,
  content_hash text NOT NULL,
  chunk_position integer NOT NULL,
  content text NOT NULL,
  searchable tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  PRIMARY KEY (repository_scope, knowledge_id, content_hash),
  FOREIGN KEY (repository_scope, knowledge_id)
    REFERENCES knowledge_search_documents ON DELETE CASCADE
);
CREATE INDEX knowledge_search_chunks_full_text ON knowledge_search_chunks USING gin (searchable);
