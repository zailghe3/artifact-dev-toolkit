CREATE TABLE knowledge_embedding_settings (
  repository_id bigint PRIMARY KEY,
  settings jsonb,
  enabled boolean NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  migration_invalid boolean NOT NULL DEFAULT false,
  updated_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT enabled OR settings IS NOT NULL)
);

CREATE TABLE tool_permission_initializations (
  repository_id bigint PRIMARY KEY,
  initialized_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tool_permission_grants (
  repository_id bigint NOT NULL REFERENCES tool_permission_initializations ON DELETE CASCADE,
  github_id bigint NOT NULL,
  login text NOT NULL,
  role text NOT NULL CHECK (role IN ('operator', 'approver', 'policy_admin', 'knowledge_maintainer', 'permission_admin')),
  PRIMARY KEY (repository_id, github_id, role)
);

CREATE TABLE tool_permission_legacy_identities (
  repository_id bigint NOT NULL REFERENCES tool_permission_initializations ON DELETE CASCADE,
  login text NOT NULL,
  github_id bigint NOT NULL,
  PRIMARY KEY (repository_id, login)
);

CREATE TABLE tool_permission_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL,
  actor_id bigint,
  subject_id bigint NOT NULL,
  login text NOT NULL,
  role text NOT NULL,
  granted boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE agent_tool_approvals ADD COLUMN decided_by_id bigint;
