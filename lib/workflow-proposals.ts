import {
  isProposalBlock, proposalsFromOutput, workflowProposalSchema, verificationReportSchema, verificationAdmissionSchema,
  type DefinitionObservation, type ImplementationEvidence, type ImplementationLineage, type ImplementationRequest,
  type ProposalKind, type WorkflowProposal, type VerificationAdmission, type VerificationResult,
} from "../adt-runtime/src/advisor-proposal-contract.ts";
import type { ResolvedEvidence } from "../adt-runtime/src/evidence-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { agentDigest } from "./agent-journal.ts";
import { resolveObservedEvidence } from "./adt-evidence.ts";
import { normalizeArtifactMetadata, serializeArtifactMarkdown } from "./artifact-contract.ts";
import { ArtifactSecretRejectedError, assertNoSecrets } from "./artifact-repository.ts";
import type { RunRepositoryContext, WorkflowRun } from "./workflow-storage.ts";
import { type ManagedPublicationAssociation } from "./managed-pull-request-publication.ts";
import { guidedImplementationPlan, assertVerificationWorkflow } from "./guided-implementation.ts";

export type ProposalState = "generated" | "under-review" | "accepted" | "rejected" | "superseded" |
  "publishing" | "published" | "conflict" | "uncertain";
type ProposalRow = {
  id: string; run_id: string; activation_id: string; node_id: string; generation: number;
  source_node_id: string | null; source_activation_id: string | null; workflow_id: string; workflow_revision: string;
  kind: ProposalKind; revision: number; accepted_revision: number | null; state: ProposalState;
  document: string; publication: string | null; publication_request_id: string | null;
};
export type ProposalAction = { kind: ProposalKind; id: string; label: string };
const scopeKey = (scope: RunRepositoryContext) => agentDigest([scope.repositoryId, scope.installationId,
  scope.owner.toLowerCase(), scope.repository.toLowerCase(), scope.branch, scope.root]);

function validatedProposal(value: unknown) {
  const proposal = workflowProposalSchema.parse(value);
  if (Buffer.byteLength(JSON.stringify(proposal)) > 64_000) throw new Error("proposal_invalid");
  assertNoSecrets(JSON.stringify(proposal));
  if (proposal.kind === "artifact-proposal") {
    normalizeArtifactMetadata(proposal.metadata);
    assertNoSecrets(serializeArtifactMarkdown(proposal.metadata, proposal.body));
  }
  return proposal;
}

export async function recordWorkflowProposals(db: PostgresWorkflowDatabase, run: WorkflowRun) {
  if (!run.repositoryContext) throw Error("permission_denied");
  const { results } = await db.prepare(`SELECT * FROM committed_workflow_proposals(?) ORDER BY sequence,activation_id LIMIT 33`)
    .bind(run.id).all<{ activation_id: string; node_id: string; sequence: number; kind: string; content: string; source: string | null }>();
  if (results.length > 32) throw new Error("proposal_output_invalid");
  const scope = scopeKey(run.repositoryContext);
  for (const output of results) {
    if (!isProposalBlock(output.kind)) throw new Error("proposal_output_invalid");
    const proposals = proposalsFromOutput(output.content, output.kind).map(validatedProposal);
    if (!proposals.length) continue;
    const source = output.source ? JSON.parse(output.source) as { nodeId: string; activationId: string } : undefined;
    await db.prepare(`INSERT INTO workflow_proposal_outputs
      (run_id,activation_id,node_id,generation,source_node_id,source_activation_id,sequence,original_output)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .bind(run.id, output.activation_id, output.node_id, run.workflowGeneration, source?.nodeId ?? null,
        source?.activationId ?? null, output.sequence, output.content).run();
    for (const [ordinal, proposal] of proposals.entries()) {
      const id = agentDigest([run.id, run.workflowGeneration, output.activation_id, output.kind, ordinal]);
      await db.prepare(`INSERT INTO workflow_proposals(id,repository_scope,run_id,activation_id,kind)
        VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(id, scope, run.id, output.activation_id, output.kind).run();
      await db.prepare(`INSERT INTO workflow_proposal_revisions(proposal_id,revision,document)
        VALUES (?,1,?::jsonb) ON CONFLICT DO NOTHING`).bind(id, JSON.stringify(proposal)).run();
    }
  }
}

export async function workflowProposalActions(db: PostgresWorkflowDatabase, runId: string): Promise<ProposalAction[]> {
  const { results } = await db.prepare(`SELECT p.id,p.kind,d.document->>'title' AS label
    FROM workflow_proposals p JOIN workflow_proposal_outputs o USING (run_id,activation_id)
    JOIN workflow_proposal_revisions d ON d.proposal_id=p.id AND d.revision=1
    WHERE p.run_id=? ORDER BY o.sequence,p.id LIMIT 24`).bind(runId).all<ProposalAction>();
  return results;
}

const fields = `p.*,o.node_id,o.generation,o.source_node_id,o.source_activation_id,r.workflow_id,r.workflow_revision,d.document`;
const joined = `workflow_proposals p JOIN workflow_proposal_outputs o USING (run_id,activation_id)
  JOIN workflow_runs r ON r.id=p.run_id JOIN workflow_proposal_revisions d ON d.proposal_id=p.id AND d.revision=p.revision`;

function view(row: ProposalRow) {
  const publication: unknown = row.publication ? JSON.parse(row.publication) : null;
  const failure = row.state !== "published" && publication && typeof publication === "object" && "failure" in publication
    ? executionFailureEvidenceSchema.safeParse(publication.failure).data : undefined;
  return { id: row.id, runId: row.run_id, activationId: row.activation_id, generation: row.generation,
    workflowId: row.workflow_id, workflowRevision: row.workflow_revision, kind: row.kind,
    document: workflowProposalSchema.parse(JSON.parse(row.document)), state: row.state, revision: row.revision,
    acceptedRevision: row.accepted_revision, publication: row.state === "published" ? publication : null, publicationFailure: failure };
}

export type ProposalSummary = ReturnType<typeof view>;
export type ImplementationAttempt = {
  requestId: string; runId: string; proposalRevision: number; brief: string; status: string; workflowId: string;
  commitSha: string | null; pullRequestUrl: string | null; pullRequestNumber: number | null;
  lineage: ImplementationLineage | null; inputDigest: string | null;
  managedPublication: (ManagedPublicationAssociation & { step_id: string }) | null;
};
export type ProposalVerification = {
  id: string; requestId: string | null; implementationRevision: string; results: VerificationResult[];
  proposalRevision: number | null; evidence: ImplementationEvidence & { supportingEvidence?: ResolvedEvidence[];
    limitations?: string[]; acceptedObservation?: ImplementationEvidence; verificationRunId?: string }; createdAt: string;
};
type VerificationRunRow = { id: string; runId: string; status: string; context: string; requestedBy: number };
const attemptProjection = `SELECT a.request_id AS "requestId",a.run_id AS "runId",a.proposal_revision AS "proposalRevision",
  a.brief,a.lineage,a.input_digest AS "inputDigest",r.status,r.workflow_id AS "workflowId",
  p.commit_sha AS "commitSha",p.pull_request_url AS "pullRequestUrl",p.pull_request_number AS "pullRequestNumber",
  to_jsonb(p)-'created_at'-'updated_at'-'run_id' AS "managedPublication"
  FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
  LEFT JOIN LATERAL (SELECT * FROM workflow_managed_pull_requests
    WHERE run_id=r.id ORDER BY created_at DESC,step_id LIMIT 1) p ON true`;
type AttemptRow = Omit<ImplementationAttempt, "lineage" | "managedPublication"> & { lineage: string | null; managedPublication: string | null };
const attemptView = (item: AttemptRow): ImplementationAttempt => ({ ...item,
  lineage: item.lineage ? JSON.parse(item.lineage) as ImplementationLineage : null,
  managedPublication: item.managedPublication ? JSON.parse(item.managedPublication) as ImplementationAttempt["managedPublication"] : null,
});
const verificationProjection = `SELECT id,request_id AS "requestId",implementation_revision AS "implementationRevision",
  proposal_revision AS "proposalRevision",results,evidence,created_at AS "createdAt" FROM workflow_proposal_verifications`;
type VerificationRow = Omit<ProposalVerification, "results" | "evidence"> & { results: string; evidence: string };
const verificationView = (value: VerificationRow): ProposalVerification => ({ ...value, results: JSON.parse(value.results), evidence: JSON.parse(value.evidence) });
const verificationPageSize = 12;

export class WorkflowProposals {
  private readonly key: string;
  private readonly db: PostgresWorkflowDatabase;
  private readonly scope: RunRepositoryContext;
  constructor(db: PostgresWorkflowDatabase, scope: RunRepositoryContext) {
    this.db = db;
    this.scope = scope;
    this.key = scopeKey(scope);
  }

  private async row(id: string, db = this.db) {
    const row = await db.prepare(`SELECT ${fields} FROM ${joined}
      WHERE p.repository_scope=? AND p.id=? AND r.status='succeeded'`).bind(this.key, id).first<ProposalRow>();
    if (!row) throw new Error("proposal_not_found");
    return row;
  }

  private references(row: ProposalRow, document: WorkflowProposal) {
    const origin = row.source_node_id && row.source_activation_id
      ? { nodeId: row.source_node_id, activationId: row.source_activation_id } : undefined;
    return resolveObservedEvidence(this.db, this.scope, row.run_id, origin, document.evidence);
  }

  private async activeImplementation(id: string, db = this.db) {
    return Boolean(await db.prepare(`SELECT 1 FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
      WHERE a.proposal_id=? AND r.status NOT IN ('succeeded','failed','cancelled','rejected') LIMIT 1`).bind(id).first());
  }

  async list(query = "", state?: string, kind?: ProposalKind) {
    const { results } = await this.db.prepare(`SELECT ${fields},
      (SELECT r2.status FROM workflow_proposal_attempts a JOIN workflow_runs r2 ON r2.id=a.run_id
        WHERE a.proposal_id=p.id ORDER BY a.created_at DESC LIMIT 1) AS implementation_status,
      (SELECT r2.status FROM workflow_proposal_verification_runs v JOIN workflow_runs r2 ON r2.id=v.run_id
        WHERE v.proposal_id=p.id ORDER BY v.created_at DESC LIMIT 1) AS verification_status,
      EXISTS(SELECT 1 FROM workflow_proposal_verifications v WHERE v.proposal_id=p.id) AS has_verification FROM ${joined}
      WHERE p.repository_scope=? AND r.status='succeeded'
        AND (?='' OR position(lower(?) in lower(concat_ws(' ',d.document->>'title',d.document->>'summary')))>0)
        AND (?::text IS NULL OR p.state=?) AND (?::text IS NULL OR p.kind=?)
      ORDER BY p.updated_at DESC,p.id LIMIT 30`).bind(this.key, query, query, state ?? null, state ?? null, kind ?? null, kind ?? null)
      .all<ProposalRow & { implementation_status: string | null; verification_status: string | null; has_verification: boolean }>();
    return results.map(row => {
      const { document, ...summary } = view(row);
      return { ...summary, title: document.title, implementationStatus: row.implementation_status,
        verificationRunStatus: row.verification_status, hasVerification: row.has_verification };
    });
  }

  async detail(id: string) {
    const row = await this.row(id);
    const proposal = view(row);
    const [evidence, history, attempts, verification, original, verificationRuns, definitionObservations] = await Promise.all([
      this.references(row, proposal.document),
      this.db.prepare(`SELECT revision,edited_by AS "editedBy",created_at AS "createdAt",decision
        FROM workflow_proposal_revisions WHERE proposal_id=? ORDER BY revision DESC`).bind(id).all<{
          revision: number; editedBy: number | null; createdAt: string; decision: string | null;
        }>(),
      this.db.prepare(`${attemptProjection} WHERE a.proposal_id=? ORDER BY a.created_at DESC,a.request_id LIMIT 30`).bind(id).all<AttemptRow>(),
      this.verificationHistory(id, 0),
      this.db.prepare(`SELECT original_output FROM workflow_proposal_outputs WHERE run_id=? AND activation_id=?`)
        .bind(row.run_id, row.activation_id).first<string>("original_output"),
      this.db.prepare(`SELECT v.id,v.run_id AS "runId",r.status,v.context,v.requested_by AS "requestedBy",
        EXISTS(SELECT 1 FROM workflow_proposal_verifications reviewed WHERE reviewed.id=v.id AND reviewed.proposal_id=v.proposal_id) AS accepted
        FROM workflow_proposal_verification_runs v JOIN workflow_runs r ON r.id=v.run_id
        WHERE v.proposal_id=? ORDER BY v.created_at DESC LIMIT 30`).bind(id).all<VerificationRunRow & {accepted: boolean}>(),
      this.db.prepare(`SELECT proposal_revision AS "proposalRevision",observation
        FROM workflow_proposal_definition_observations WHERE proposal_id=? ORDER BY proposal_revision DESC`)
        .bind(id).all<{ proposalRevision: number; observation: string }>(),
    ]);
    return { ...proposal, evidence, history: history.results, attempts: attempts.results.map(attemptView),
      verification: verification.records, nextVerificationOffset: verification.nextOffset,
      verificationRuns: verificationRuns.results.map(({ context, id, runId, status, accepted }) => {
        const { requestId, proposalRevision, observation } = verificationAdmissionSchema.parse(JSON.parse(context));
        return { id, runId, status, accepted, requestId, proposalRevision, head: observation.head };
      }),
      definitionObservations: definitionObservations.results.map(({ proposalRevision, observation }) => ({ proposalRevision,
        ...JSON.parse(observation) as DefinitionObservation })), originalOutput: original };
  }

  async attempt(id: string, requestId: string) {
    await this.row(id);
    const row = await this.db.prepare(`${attemptProjection} WHERE a.proposal_id=? AND a.request_id=?`).bind(id, requestId).first<AttemptRow>();
    if (!row) throw Error("proposal_not_found");
    return attemptView(row);
  }

  async verificationRecord(id: string, recordId: string) {
    await this.row(id);
    const row = await this.db.prepare(`${verificationProjection} WHERE proposal_id=? AND id=?`).bind(id, recordId).first<VerificationRow>();
    if (!row) throw Error("proposal_not_found");
    return verificationView(row);
  }

  async verificationOwner(recordId: string) {
    const id = await this.db.prepare(`SELECT p.id FROM workflow_proposal_verifications v JOIN workflow_proposals p ON p.id=v.proposal_id
      WHERE v.id=? AND p.repository_scope=?`).bind(recordId, this.key).first<string>("id");
    if (!id) throw Error("proposal_not_found");
    return id;
  }

  async verificationHistory(id: string, offset: number) {
    await this.row(id);
    const { results } = await this.db.prepare(`${verificationProjection} WHERE proposal_id=? ORDER BY created_at DESC,id LIMIT ? OFFSET ?`)
      .bind(id, verificationPageSize + 1, offset).all<VerificationRow>();
    return { records: results.slice(0, verificationPageSize).map(verificationView), nextOffset: results.length > verificationPageSize ? offset + verificationPageSize : null };
  }

  async revision(id: string, revision: number) {
    await this.row(id);
    const result = await this.db.prepare("SELECT document FROM workflow_proposal_revisions WHERE proposal_id=? AND revision=?")
      .bind(id, revision).first<string>("document");
    if (!result) throw new Error("proposal_not_found");
    return workflowProposalSchema.parse(JSON.parse(result));
  }

  async update(id: string, revision: number, action: "edit" | "review" | "accept" | "reject" | "supersede", actor: number, input?: unknown) {
    await this.db.transaction(async db => {
      const row = await this.row(id, db);
      if (row.revision !== revision) throw new Error("proposal_conflict");
      const reviewing = ["generated", "under-review"].includes(row.state) || row.state === "conflict" && row.kind === "artifact-proposal";
      if (action === "edit") {
        if (!(reviewing || row.state === "accepted" && row.kind === "artifact-proposal") || revision >= 100) throw new Error("proposal_conflict");
        const proposal = validatedProposal(input);
        if (proposal.kind !== row.kind) throw new Error("proposal_invalid");
        if (row.state === "accepted") {
          const prior = view(row).document;
          if (prior.kind !== "artifact-proposal" || proposal.kind !== "artifact-proposal" ||
              prior.expectedRevision === proposal.expectedRevision || prior.metadata.id !== proposal.metadata.id) throw new Error("proposal_conflict");
        }
        await db.prepare(`INSERT INTO workflow_proposal_revisions(proposal_id,revision,document,edited_by)
          VALUES (?,?,?::jsonb,?)`).bind(id, revision + 1, JSON.stringify(proposal), actor).run();
        await db.prepare(`UPDATE workflow_proposals SET revision=revision+1,state='under-review',accepted_revision=NULL,
          publication_request_id=NULL,publication=NULL,updated_at=now() WHERE id=?`).bind(id).run();
        return;
      }
      if (action === "supersede") {
        if (row.state !== "accepted" && row.state !== "published") throw new Error("proposal_conflict");
      } else if (!reviewing || action === "accept" && row.state !== "under-review") throw new Error("proposal_conflict");
      const state = { review: "under-review", accept: "accepted", reject: "rejected", supersede: "superseded" }[action];
      const acceptedRevision = action === "accept" ? revision : row.accepted_revision;
      if (action === "accept" || action === "reject") await db.prepare(`UPDATE workflow_proposal_revisions
        SET decision=?,decided_by=?,decided_at=now() WHERE proposal_id=? AND revision=?`)
        .bind(state, actor, id, revision).run();
      await db.prepare(`UPDATE workflow_proposals SET state=?,accepted_revision=?,decided_by=?,updated_at=now()
        WHERE id=?`).bind(state, acceptedRevision, actor, id).run();
    });
    return this.detail(id);
  }

  async claimArtifact(id: string, revision: number, requestId: string, actor: number, kind: "artifact" | "definition" = "artifact") {
    return this.db.transaction(async db => {
      const row = await this.row(id, db);
      const document = view(row).document;
      const eligible = kind === "artifact" ? document.kind === "artifact-proposal" :
        document.kind === "improvement-proposal" && ["agent","workflow"].includes(document.target.kind) &&
        Boolean(document.target.revision && document.replacementDefinition);
      if (!eligible || row.accepted_revision !== revision) throw new Error("proposal_conflict");
      if (["published", "publishing", "uncertain"].includes(row.state)) return { claimed: false as const, proposal: view(row) };
      if (row.state !== "accepted") throw new Error("proposal_conflict");
      await db.prepare(`UPDATE workflow_proposals SET state='publishing',publication_request_id=?,published_by=?,updated_at=now()
        WHERE id=?`).bind(requestId, actor, id).run();
      return { claimed: true as const, proposal: view(row) };
    });
  }

  async finishArtifact(id: string, requestId: string, actor: number, state: "published" | "conflict" | "uncertain",
    publication?: { artifactId: string; fileSha: string; commitSha: string; commitUrl: string } |
      { definitionId: string; definitionKind: "agent" | "workflow"; fileSha: string } |
      { artifactId: string; fileSha: string; observedGitRevision: string }, failure?: ExecutionFailureEvidence) {
    const row = await this.row(id);
    const document = view(row).document;
    if ((state === "published") !== Boolean(publication) || state === "published" && failure ||
        publication && "artifactId" in publication &&
          (document.kind !== "artifact-proposal" || document.metadata.id !== publication.artifactId) ||
        publication && "definitionId" in publication &&
          (document.kind !== "improvement-proposal" || document.target.id !== publication.definitionId ||
            document.target.kind !== publication.definitionKind)) throw new Error("proposal_conflict");
    const observation = publication ?? (failure ? { failure: executionFailureEvidenceSchema.parse(failure) } : null);
    const write = await this.db.prepare(`UPDATE workflow_proposals SET state=?,publication=?::jsonb,updated_at=now()
      WHERE id=? AND repository_scope=? AND publication_request_id=? AND published_by=? AND state='publishing'`)
      .bind(state, observation ? JSON.stringify(observation) : null, id, this.key, requestId, actor).run();
    if (write.meta.changes !== 1) throw new Error("proposal_conflict");
    return this.detail(id);
  }

  async reconcileArtifact(id: string, revision: number, artifact: { artifactId: string; fileSha: string; observedGitRevision: string }) {
    const document = view(await this.row(id)).document;
    if (document.kind !== "artifact-proposal" || document.metadata.id !== artifact.artifactId ||
        document.expectedRevision === artifact.fileSha) throw new Error("proposal_conflict");
    const write = await this.db.prepare(`UPDATE workflow_proposals SET state='published',publication=?::jsonb,updated_at=now()
      WHERE id=? AND repository_scope=? AND accepted_revision=? AND kind='artifact-proposal' AND state IN ('publishing','uncertain')`)
      .bind(JSON.stringify(artifact), id, this.key, revision).run();
    if (write.meta.changes !== 1) throw new Error("proposal_conflict");
    return this.detail(id);
  }

  async reconcileDefinition(id: string, revision: number, observation: DefinitionObservation, actor: number) {
    await this.db.transaction(async db => {
      const row = await this.row(id, db);
      const document = view(row).document;
      if (row.revision !== revision || row.accepted_revision !== revision || !row.publication_request_id ||
          !["publishing", "uncertain", "conflict"].includes(row.state) || document.kind !== "improvement-proposal" ||
          !document.replacementDefinition || document.target.kind !== observation.definitionKind ||
          document.target.id !== observation.definitionId || document.target.revision !== observation.expectedRevision ||
          (observation.status === "unchanged") !== (observation.observedRevision === observation.expectedRevision) ||
          observation.status === "matching" && !observation.observedRevision) throw Error("proposal_conflict");
      const saved = await db.prepare(`INSERT INTO workflow_proposal_definition_observations
        (proposal_id,proposal_revision,publication_request_id,observation,observed_by,observed_at)
        VALUES (?,?,?,?::jsonb,?,?::timestamptz) ON CONFLICT (proposal_id,proposal_revision) DO UPDATE SET
        observation=EXCLUDED.observation,observed_by=EXCLUDED.observed_by,observed_at=EXCLUDED.observed_at
        WHERE EXCLUDED.observed_at>=workflow_proposal_definition_observations.observed_at`)
        .bind(id, revision, row.publication_request_id, JSON.stringify(observation), actor, observation.observedAt).run();
      if (saved.meta.changes !== 1) return;
      if (observation.status === "matching") {
        await db.prepare(`UPDATE workflow_proposals SET state='published',publication=?::jsonb,updated_at=now() WHERE id=?`)
          .bind(JSON.stringify({ ...observation, fileSha: observation.observedRevision, provenance: "observed-in-git" }), id).run();
      } else {
        await db.prepare("UPDATE workflow_proposals SET state=?,updated_at=now() WHERE id=?")
          .bind(observation.status === "conflict" ? "conflict" : row.state, id).run();
      }
    });
    return this.detail(id);
  }

  async renewBaseline(id: string, revision: number, observedRevision: string, actor: number) {
    await this.db.transaction(async db => {
      const row = await this.row(id, db);
      const document = view(row).document;
      if (row.revision !== revision || row.accepted_revision !== revision || revision >= 100 ||
          document.kind !== "improvement-proposal" || !document.target.revision) throw Error("proposal_conflict");
      if (document.target.kind === "agent" || document.target.kind === "workflow") {
        if (row.state === "accepted") {
          if (document.target.revision === observedRevision) throw Error("proposal_conflict");
        } else {
          if (!["publishing", "uncertain", "conflict"].includes(row.state)) throw Error("proposal_conflict");
          const observed = await db.prepare(`SELECT observation->>'status' AS status,observation->>'observedRevision' AS revision
            FROM workflow_proposal_definition_observations WHERE proposal_id=? AND proposal_revision=? AND publication_request_id=?`)
            .bind(id, revision, row.publication_request_id).first<{ status: string; revision: string }>();
          if (observed?.revision !== observedRevision || !["unchanged", "conflict"].includes(observed.status)) throw Error("proposal_conflict");
        }
      } else if (row.state !== "accepted" || document.target.revision === observedRevision || await this.activeImplementation(id, db)) {
        throw Error("proposal_conflict");
      }
      const updated = validatedProposal({ ...document, target: { ...document.target, revision: observedRevision } });
      await db.prepare(`INSERT INTO workflow_proposal_revisions(proposal_id,revision,document,edited_by)
        VALUES (?,?,?::jsonb,?)`).bind(id, revision + 1, JSON.stringify(updated), actor).run();
      await db.prepare(`UPDATE workflow_proposals SET revision=revision+1,state='under-review',accepted_revision=NULL,
        publication_request_id=NULL,publication=NULL,updated_at=now() WHERE id=?`).bind(id).run();
    });
    return this.detail(id);
  }

  async linkImplementation(id: string, revision: number, requestId: string, run: WorkflowRun, actor: number,
    lineage?: ImplementationRequest["lineage"], inputDigest?: string) {
    const row = await this.row(id);
    if (row.kind !== "improvement-proposal" || row.state !== "accepted" || row.accepted_revision !== revision)
      throw new Error("proposal_conflict");
    const document = view(row).document;
    const managed = Object.values(run.managedCodeRepositoryContexts ?? {});
    const approved = document.kind === "improvement-proposal" ? document.target.repository?.toLowerCase() : undefined;
    if (!approved || !managed.length || run.executionPolicy === "read-only" ||
        managed.some(repository => `${repository.owner}/${repository.repository}`.toLowerCase() !== approved)) throw Error("permission_denied");
    const { id: runId, initialInput: brief } = run;
    const current = await this.db.prepare(`SELECT run_id,brief,requested_by,proposal_revision,lineage,input_digest FROM workflow_proposal_attempts
      WHERE proposal_id=? AND request_id=?`).bind(id,requestId).first<{
        run_id: string; brief: string; requested_by: number; proposal_revision: number; lineage: string | null; input_digest: string | null;
      }>();
    if (current) {
      if (current.run_id !== runId || current.brief !== brief || current.requested_by !== actor || current.proposal_revision !== revision ||
          current.input_digest !== (inputDigest ?? null) || agentDigest(current.lineage ? JSON.parse(current.lineage) : null) !== agentDigest(lineage ?? null))
        throw Error("proposal_conflict");
      return;
    }
    const hasAttempt = Boolean(await this.db.prepare("SELECT 1 FROM workflow_proposal_attempts WHERE proposal_id=? LIMIT 1").bind(id).first());
    if (await this.activeImplementation(id) || hasAttempt === (!lineage || lineage.mode === "initial")) throw Error("proposal_conflict");
    if (lineage) {
      if (!inputDigest || document.kind !== "improvement-proposal" || lineage.baseline !== document.target.revision) throw Error("proposal_conflict");
      const { options, repository } = guidedImplementationPlan(run);
      if (lineage.mode === "correction") {
        const prior = lineage.prior;
        const source = await this.db.prepare(`SELECT a.run_id,v.implementation_revision,v.results,d.document,r.status,
          p.repository_id,p.installation_id,p.base_branch,p.head_branch,p.runner_job_id,p.repository_task_id,p.pull_request_number
          FROM workflow_proposal_attempts a JOIN workflow_proposal_verifications v USING (proposal_id,request_id)
          JOIN workflow_proposal_revisions d ON d.proposal_id=v.proposal_id AND d.revision=COALESCE(v.proposal_revision,a.proposal_revision)
          JOIN workflow_runs r ON r.id=a.run_id
          JOIN workflow_managed_pull_requests p ON p.run_id=a.run_id AND p.step_id=?
          WHERE a.proposal_id=? AND a.request_id=? AND v.id=? AND NOT EXISTS (
            SELECT 1 FROM workflow_proposal_attempts newer JOIN workflow_runs next ON next.id=newer.run_id
            JOIN workflow_managed_pull_requests later ON later.run_id=newer.run_id
            WHERE newer.proposal_id=a.proposal_id AND newer.created_at>a.created_at AND next.status='succeeded'
              AND later.repository_id=p.repository_id AND later.pull_request_number=p.pull_request_number
          )`).bind(prior.publishNodeId, id, prior.priorRequestId, prior.reviewId).first<ManagedPublicationAssociation & {
            run_id: string; implementation_revision: string; results: string; document: string; status: string;
          }>();
        if (!source || source.status !== "succeeded" || source.run_id !== prior.priorRunId || source.implementation_revision !== prior.reviewedHead ||
            source.repository_id !== repository.repositoryId || source.installation_id !== repository.installationId ||
            source.base_branch !== repository.baseBranch || source.head_branch !== prior.headBranch || source.runner_job_id !== prior.runnerJobId ||
            source.repository_task_id !== prior.repositoryTaskId || source.pull_request_number !== prior.pullRequestNumber ||
            options.continueFrom?.runId !== prior.priorRunId || options.continueFrom.publishNodeId !== prior.publishNodeId ||
            !(JSON.parse(source.results) as VerificationResult[]).some(result => result.outcome !== "satisfied")) throw Error("proposal_conflict");
        const reviewed = workflowProposalSchema.parse(JSON.parse(source.document));
        if (reviewed.kind !== "improvement-proposal" ||
            agentDigest({ ...reviewed, target: { ...reviewed.target, revision: lineage.baseline } }) !== agentDigest(document)) throw Error("proposal_conflict");
      } else if (options.continueFrom) throw Error("proposal_conflict");
    }
    await this.db.prepare(`INSERT INTO workflow_proposal_attempts
      (proposal_id,request_id,proposal_revision,run_id,brief,requested_by,lineage,input_digest) VALUES (?,?,?,?,?,?,?::jsonb,?)`)
      .bind(id, requestId, revision, runId, brief, actor, lineage ? JSON.stringify(lineage) : null, inputDigest ?? null).run();
    await this.db.prepare("UPDATE workflow_proposals SET updated_at=now() WHERE id=?").bind(id).run();
  }

  private async approvedVerification(id: string, requestId: string | null, number: number, evidence: ImplementationEvidence, db = this.db) {
    const accepted = await db.prepare(`SELECT document FROM workflow_proposal_revisions
      WHERE proposal_id=? AND revision=? AND decision='accepted'`).bind(id, number).first<string>("document");
    if (!accepted) throw Error("proposal_conflict");
    const proposal = workflowProposalSchema.parse(JSON.parse(accepted));
    if (proposal.kind !== "improvement-proposal") throw Error("proposal_conflict");
    if (requestId && "pullRequestNumber" in evidence) {
      const associated = await db.prepare(`SELECT 1 FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
        JOIN workflow_managed_pull_requests p ON p.run_id=a.run_id WHERE a.proposal_id=? AND a.request_id=?
        AND a.proposal_revision=? AND r.status='succeeded' AND p.pull_request_number=?`).bind(id, requestId, number, evidence.pullRequestNumber).first();
      if (!associated) throw Error("proposal_conflict");
    } else if (requestId || "pullRequestNumber" in evidence || proposal.target.kind !== evidence.definitionKind ||
        proposal.target.id !== evidence.definitionId || proposal.target.revision !== evidence.baseline) throw Error("proposal_conflict");
    return proposal;
  }

  async linkVerification(input: VerificationAdmission, run: WorkflowRun, actor: number) {
    const row = await this.row(input.proposalId);
    if (!["accepted", "published", "superseded"].includes(row.state)) throw Error("proposal_conflict");
    assertVerificationWorkflow(run);
    const old = await this.db.prepare(`SELECT run_id,requested_by,context FROM workflow_proposal_verification_runs WHERE proposal_id=? AND id=?`)
      .bind(input.proposalId, input.id).first<{ run_id: string; requested_by: number; context: string }>();
    if (old) {
      const saved = verificationAdmissionSchema.parse(JSON.parse(old.context));
      if (old.run_id !== run.id || old.requested_by !== actor || saved.requestId !== input.requestId ||
          saved.proposalRevision !== input.proposalRevision || saved.observation.head !== input.observation.head) throw Error("proposal_conflict");
      return;
    }
    await this.approvedVerification(input.proposalId, input.requestId, input.proposalRevision, input.observation);
    assertNoSecrets(JSON.stringify(input));
    await this.db.prepare(`INSERT INTO workflow_proposal_verification_runs(proposal_id,id,run_id,proposal_revision,context,requested_by)
      VALUES (?,?,?,?,?::jsonb,?)`).bind(input.proposalId, input.id, run.id, input.proposalRevision, JSON.stringify(input), actor).run();
    await this.db.prepare("UPDATE workflow_proposals SET updated_at=now() WHERE id=?").bind(input.proposalId).run();
  }

  async verificationDraft(id: string, verificationId: string) {
    await this.row(id);
    const row = await this.db.prepare(`SELECT v.id,v.run_id AS "runId",r.status,v.context FROM workflow_proposal_verification_runs v
      JOIN workflow_runs r ON r.id=v.run_id WHERE v.proposal_id=? AND v.id=?`).bind(id, verificationId).first<VerificationRunRow>();
    if (!row) throw Error("proposal_not_found");
    const context = verificationAdmissionSchema.parse(JSON.parse(row.context));
    if (row.status !== "succeeded") return { status: row.status, runId: row.runId, context } as const;
    const attempt = await this.db.prepare(`SELECT step_id,graph_activation_id,
      CASE WHEN octet_length(output_text)<=64000 THEN output_text END AS output_text
      FROM workflow_step_attempts WHERE run_id=? AND status='succeeded' ORDER BY ordinal DESC LIMIT 1`)
      .bind(row.runId).first<{ step_id: string; graph_activation_id: string | null; output_text: string | null }>();
    const invalid = (cause: ExecutionFailureEvidence["cause"]) => ({status: "invalid" as const, runId: row.runId, context,
      failure: {component: "adt_runtime" as const, cause}});
    let decoded: unknown;
    try { decoded = JSON.parse(attempt?.output_text ?? ""); }
    catch { return invalid("response_json_invalid"); }
    const parsed = verificationReportSchema.safeParse(decoded);
    if (!parsed.success) return invalid("response_schema_invalid");
    const report = parsed.data;
    const approved = await this.approvedVerification(id, context.requestId, context.proposalRevision, context.observation);
    const refs = [...new Set(report.results.flatMap(result => result.evidence))];
    if (report.results.length !== approved.acceptanceCriteria.length || new Set(report.results.map(result => result.criterion)).size !== report.results.length ||
        report.results.some(result => result.criterion > approved.acceptanceCriteria.length || result.outcome !== "not-verifiable" && !result.evidence.length) ||
        refs.length > 48) return invalid("proposal_verification_evidence_unverified");
    try { assertNoSecrets(JSON.stringify(report)); }
    catch (error) { if (error instanceof ArtifactSecretRejectedError) return invalid("proposal_validation_rejected"); throw error; }
    const frozen = new Map(context.sources.map(({ reference, ...source }) => [reference, { reference, source, status: "verified" as const }]));
    const observed = await resolveObservedEvidence(this.db, this.scope, row.runId,
      attempt?.graph_activation_id ? { nodeId: attempt.step_id, activationId: attempt.graph_activation_id } : undefined,
      refs.filter(ref => !frozen.has(ref)));
    if (observed.some(item => item.status !== "verified")) return invalid("proposal_verification_evidence_unverified");
    return { status: "reviewable" as const, runId: row.runId, context, report,
      sources: [...[...frozen.values()].filter(item => refs.includes(item.reference)), ...observed] };
  }

  async acceptVerification(id: string, verificationId: string, evidence: ImplementationEvidence, actor: number) {
    const draft = await this.verificationDraft(id, verificationId);
    if (draft.status !== "reviewable" || !draft.report || evidence.head !== draft.context.observation.head) throw Error("proposal_conflict");
    return this.verify(id, verificationId, draft.context.requestId, evidence.head, draft.report.results, draft.context.observation, actor,
      draft.context.proposalRevision, { supportingEvidence: draft.sources, limitations: [...draft.context.limitations, ...draft.report.limitations],
        acceptedObservation: evidence, verificationRunId: draft.runId });
  }

  async verify(id: string, recordId: string, requestId: string | null, revision: string, results: VerificationResult[],
    evidence: ImplementationEvidence, actor: number, proposalRevision?: number, support?: Pick<ProposalVerification["evidence"],
    "supportingEvidence" | "limitations" | "acceptedObservation" | "verificationRunId">) {
    if (!evidence || typeof evidence !== "object" || !("head" in evidence) || evidence.head !== revision ||
        (requestId !== null) !== ("pullRequestNumber" in evidence)) throw new Error("proposal_conflict");
    await this.db.transaction(async db => {
      const row = await this.row(id, db);
      if (!row.accepted_revision || !["accepted","published","superseded"].includes(row.state)) throw new Error("proposal_conflict");
      const attempt = requestId ? await db.prepare(`SELECT r.status,d.document,a.proposal_revision
        FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
        JOIN workflow_proposal_revisions d ON d.proposal_id=a.proposal_id AND d.revision=a.proposal_revision
        WHERE a.proposal_id=? AND a.request_id=?`).bind(id,requestId).first<{ status: string; document: string; proposal_revision: number }>() : null;
      if (requestId && attempt?.status !== "succeeded") throw new Error("proposal_conflict");
      const acceptedRevision = proposalRevision ?? attempt?.proposal_revision ?? row.accepted_revision;
      const proposal = proposalRevision ? await this.approvedVerification(id, requestId, acceptedRevision, evidence, db) :
        workflowProposalSchema.parse(JSON.parse(attempt?.document ?? row.document));
      if (results.some(result => result.evidence?.some(ref => !support?.supportingEvidence?.some(item => item.reference === ref && item.status === "verified"))))
        throw Error("proposal_verification_invalid");
      if (proposal.kind !== "improvement-proposal" ||
          (!requestId && !["agent","workflow"].includes(proposal.target.kind)) ||
          results.length !== proposal.acceptanceCriteria.length || new Set(results.map(result => result.criterion)).size !== results.length ||
          results.some(result => result.criterion > proposal.acceptanceCriteria.length)) throw new Error("proposal_conflict");
      assertNoSecrets(JSON.stringify(results));
      const existing = await db.prepare(`SELECT implementation_revision,results,request_id,proposal_revision FROM workflow_proposal_verifications
        WHERE id=? AND proposal_id=?`).bind(recordId, id).first<{ implementation_revision: string; results: string; request_id: string | null; proposal_revision: number | null }>();
      if (existing) {
        if (existing.implementation_revision !== revision || existing.request_id !== requestId ||
            existing.proposal_revision !== null && existing.proposal_revision !== acceptedRevision ||
            agentDigest(JSON.parse(existing.results)) !== agentDigest(results)) throw new Error("proposal_conflict");
        return;
      }
      await db.prepare(`INSERT INTO workflow_proposal_verifications
        (id,proposal_id,request_id,implementation_revision,results,evidence,reviewed_by,proposal_revision) VALUES (?,?,?,?,?::jsonb,?::jsonb,?,?)`)
        .bind(recordId,id,requestId,revision,JSON.stringify(results),JSON.stringify({ ...evidence, ...support }),actor,acceptedRevision).run();
      await db.prepare("UPDATE workflow_proposals SET updated_at=now() WHERE id=?").bind(id).run();
    });
    return this.detail(id);
  }
}
export type ProposalDetail = Awaited<ReturnType<WorkflowProposals["detail"]>>;
