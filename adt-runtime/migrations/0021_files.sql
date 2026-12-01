CREATE TABLE files (
  id uuid PRIMARY KEY,
  repository_id bigint NOT NULL,
  creator_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  modified_at timestamptz NOT NULL DEFAULT now(),
  name text NOT NULL,
  description text,
  category text,
  tags text[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('pending','available','failed','archived','deleting','deleted')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  current_version_id uuid,
  UNIQUE (repository_id, id),
  CHECK ((status IN ('available','archived')) = (current_version_id IS NOT NULL) OR status IN ('deleting','deleted'))
);
CREATE INDEX files_repository_modified ON files (repository_id, status, modified_at DESC, id);
CREATE INDEX files_repository_name ON files (repository_id, lower(name), id);

CREATE TABLE file_versions (
  id uuid PRIMARY KEY,
  file_id uuid NOT NULL,
  repository_id bigint NOT NULL,
  creator_id bigint NOT NULL,
  request_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  modified_at timestamptz NOT NULL DEFAULT now(),
  filename text NOT NULL,
  extension text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 0 AND 26214400),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  media_type text NOT NULL DEFAULT 'application/octet-stream',
  object_key text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending','uploading','uncertain','available','failed','deleted')),
  failure text,
  operation_expires_at timestamptz,
  extraction text NOT NULL DEFAULT 'pending' CHECK (extraction IN ('pending','ready','unsupported','failed','no_text','limited')),
  extraction_revision integer,
  extracted_text text,
  source text NOT NULL CHECK (source IN ('library','conversation')),
  UNIQUE (repository_id, creator_id, request_id),
  UNIQUE (file_id, version),
  UNIQUE (repository_id, file_id, id),
  FOREIGN KEY (repository_id, file_id) REFERENCES files(repository_id, id),
  CHECK (octet_length(extracted_text) <= 65536)
);
ALTER TABLE files ADD FOREIGN KEY (repository_id, id, current_version_id) REFERENCES file_versions(repository_id, file_id, id);
CREATE UNIQUE INDEX file_versions_open_upload ON file_versions(file_id) WHERE status IN ('pending','uploading','uncertain');
CREATE INDEX file_versions_recovery ON file_versions(repository_id, status, modified_at) WHERE status IN ('pending','uploading','uncertain','failed');

ALTER TABLE conversation_turns DROP CONSTRAINT conversation_turns_message_check;
ALTER TABLE conversation_turns ADD CHECK (octet_length(message) <= 65536);

CREATE TABLE file_execution_inputs (
  repository_id bigint NOT NULL,
  file_id uuid NOT NULL,
  version_id uuid NOT NULL,
  run_id text NOT NULL,
  conversation_id uuid,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 7),
  filename text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('document','image')),
  text_bytes integer CHECK (text_bytes BETWEEN 1 AND 8192),
  shortened boolean NOT NULL,
  CHECK ((mode = 'document') = (text_bytes IS NOT NULL)),
  UNIQUE (run_id, position),
  PRIMARY KEY (run_id, file_id),
  FOREIGN KEY (run_id, repository_id) REFERENCES workflow_runs(id, repository_id),
  FOREIGN KEY (conversation_id, repository_id) REFERENCES conversations(id, repository_id),
  FOREIGN KEY (repository_id, file_id, version_id) REFERENCES file_versions(repository_id, file_id, id)
);
CREATE TABLE file_execution_agents (
  run_id text NOT NULL REFERENCES workflow_runs(id),
  node_id text NOT NULL,
  PRIMARY KEY (run_id, node_id)
);
CREATE INDEX file_execution_inputs_file ON file_execution_inputs(repository_id, file_id, run_id);
CREATE TABLE file_storage_probes (
  object_key text PRIMARY KEY,
  repository_id bigint NOT NULL,
  recover_after timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);
