ALTER TABLE workflow_proposal_attempts ADD COLUMN lineage jsonb, ADD COLUMN input_digest text;

ALTER TABLE workflow_proposal_verifications ADD COLUMN proposal_revision integer;
UPDATE workflow_proposal_verifications v SET proposal_revision=a.proposal_revision
  FROM workflow_proposal_attempts a WHERE a.proposal_id=v.proposal_id AND a.request_id=v.request_id;
ALTER TABLE workflow_proposal_verifications ADD FOREIGN KEY (proposal_id,proposal_revision)
  REFERENCES workflow_proposal_revisions;

CREATE TABLE workflow_proposal_verification_runs (
  proposal_id text NOT NULL REFERENCES workflow_proposals ON DELETE CASCADE,
  id uuid NOT NULL,
  run_id text NOT NULL UNIQUE REFERENCES workflow_runs,
  proposal_revision integer NOT NULL,
  context jsonb NOT NULL,
  requested_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id,id),
  FOREIGN KEY (proposal_id,proposal_revision) REFERENCES workflow_proposal_revisions
);

CREATE TABLE workflow_proposal_definition_observations (
  proposal_id text NOT NULL REFERENCES workflow_proposals ON DELETE CASCADE,
  proposal_revision integer NOT NULL,
  publication_request_id uuid NOT NULL,
  observation jsonb NOT NULL,
  observed_by bigint NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id,proposal_revision),
  FOREIGN KEY (proposal_id,proposal_revision) REFERENCES workflow_proposal_revisions
);
