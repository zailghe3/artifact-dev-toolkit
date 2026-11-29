import {
  isProposalBlock, proposalsFromOutput, workflowProposalSchema, type ProposalKind, type WorkflowProposal, type VerificationResult,
} from "../adt-runtime/src/advisor-proposal-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { agentDigest } from "./agent-journal.ts";
import { resolveObservedEvidence } from "./adt-evidence.ts";
import { normalizeArtifactMetadata, serializeArtifactMarkdown } from "./artifact-contract.ts";
import { assertNoSecrets } from "./artifact-repository.ts";
import type { RunRepositoryContext, WorkflowRun } from "./workflow-storage.ts";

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
  return { id: row.id, runId: row.run_id, activationId: row.activation_id, generation: row.generation,
    workflowId: row.workflow_id, workflowRevision: row.workflow_revision, kind: row.kind,
    document: workflowProposalSchema.parse(JSON.parse(row.document)), state: row.state, revision: row.revision,
    acceptedRevision: row.accepted_revision, publication: row.publication ? JSON.parse(row.publication) as unknown : null };
}

export type ProposalSummary = ReturnType<typeof view>;
export type ImplementationAttempt = {
  requestId: string; runId: string; proposalRevision: number; brief: string; status: string; workflowId: string;
  commitSha: string | null; pullRequestUrl: string | null; pullRequestNumber: number | null;
};
export type ProposalVerification = {
  id: string; requestId: string | null; implementationRevision: string; results: VerificationResult[];
  evidence: unknown; createdAt: string;
};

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

  async list(query = "", state?: string, kind?: ProposalKind) {
    const { results } = await this.db.prepare(`SELECT ${fields} FROM ${joined}
      WHERE p.repository_scope=? AND r.status='succeeded'
        AND (?='' OR position(lower(?) in lower(concat_ws(' ',d.document->>'title',d.document->>'summary')))>0)
        AND (?::text IS NULL OR p.state=?) AND (?::text IS NULL OR p.kind=?)
      ORDER BY p.updated_at DESC,p.id LIMIT 30`).bind(this.key, query, query, state ?? null, state ?? null, kind ?? null, kind ?? null).all<ProposalRow>();
    return results.map(row => {
      const { document, ...summary } = view(row);
      return { ...summary, title: document.title };
    });
  }

  async detail(id: string) {
    const row = await this.row(id);
    const proposal = view(row);
    const [evidence, history, attempts, verification, original] = await Promise.all([
      this.references(row, proposal.document),
      this.db.prepare(`SELECT revision,edited_by AS "editedBy",created_at AS "createdAt"
        FROM workflow_proposal_revisions WHERE proposal_id=? ORDER BY revision DESC`).bind(id).all<{
          revision: number; editedBy: number | null; createdAt: string;
        }>(),
      this.db.prepare(`SELECT a.request_id AS "requestId",a.run_id AS "runId",a.proposal_revision AS "proposalRevision",
        a.brief,r.status,r.workflow_id AS "workflowId",p.commit_sha AS "commitSha",p.pull_request_url AS "pullRequestUrl",
        p.pull_request_number AS "pullRequestNumber"
        FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
        LEFT JOIN LATERAL (SELECT commit_sha,pull_request_url,pull_request_number FROM workflow_managed_pull_requests
          WHERE run_id=r.id ORDER BY created_at DESC LIMIT 1) p ON true
        WHERE a.proposal_id=? ORDER BY a.created_at DESC LIMIT 12`).bind(id).all<ImplementationAttempt>(),
      this.db.prepare(`SELECT id,request_id AS "requestId",implementation_revision AS "implementationRevision",
        results,evidence,created_at AS "createdAt" FROM workflow_proposal_verifications
        WHERE proposal_id=? ORDER BY created_at DESC LIMIT 12`).bind(id)
        .all<Omit<ProposalVerification, "results" | "evidence"> & { results: string; evidence: string }>(),
      this.db.prepare(`SELECT original_output FROM workflow_proposal_outputs WHERE run_id=? AND activation_id=?`)
        .bind(row.run_id, row.activation_id).first<string>("original_output"),
    ]);
    return { ...proposal, evidence, history: history.results, attempts: attempts.results,
      verification: verification.results.map(value => ({ ...value, results: JSON.parse(value.results) as VerificationResult[],
        evidence: JSON.parse(value.evidence) as unknown })), originalOutput: original };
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
      const reviewing = ["generated", "under-review", "conflict"].includes(row.state);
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
      { artifactId: string; fileSha: string; observedGitRevision: string }) {
    const row = await this.row(id);
    const document = view(row).document;
    if ((state === "published") !== Boolean(publication) ||
        publication && "artifactId" in publication &&
          (document.kind !== "artifact-proposal" || document.metadata.id !== publication.artifactId) ||
        publication && "definitionId" in publication &&
          (document.kind !== "improvement-proposal" || document.target.id !== publication.definitionId ||
            document.target.kind !== publication.definitionKind)) throw new Error("proposal_conflict");
    const write = await this.db.prepare(`UPDATE workflow_proposals SET state=?,publication=?::jsonb,updated_at=now()
      WHERE id=? AND repository_scope=? AND publication_request_id=? AND published_by=? AND state='publishing'`)
      .bind(state, publication ? JSON.stringify(publication) : null, id, this.key, requestId, actor).run();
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

  async linkImplementation(id: string, revision: number, requestId: string, run: WorkflowRun, actor: number) {
    const row = await this.row(id);
    if (row.kind !== "improvement-proposal" || row.state !== "accepted" || row.accepted_revision !== revision)
      throw new Error("proposal_conflict");
    const document = view(row).document;
    const managed = Object.values(run.managedCodeRepositoryContexts ?? {});
    const approved = document.kind === "improvement-proposal" ? document.target.repository?.toLowerCase() : undefined;
    if (!approved || !managed.length || run.executionPolicy === "read-only" ||
        managed.some(repository => `${repository.owner}/${repository.repository}`.toLowerCase() !== approved)) throw Error("permission_denied");
    const { id: runId, initialInput: brief } = run;
    const inserted = await this.db.prepare(`INSERT INTO workflow_proposal_attempts(proposal_id,request_id,proposal_revision,run_id,brief,requested_by)
      VALUES (?,?,?,?,?,?) ON CONFLICT (proposal_id,request_id) DO NOTHING`).bind(id,requestId,revision,runId,brief,actor).run();
    if (inserted.meta.changes) return;
    const current = await this.db.prepare(`SELECT run_id,brief,requested_by,proposal_revision FROM workflow_proposal_attempts
      WHERE proposal_id=? AND request_id=?`).bind(id,requestId).first<{
        run_id: string; brief: string; requested_by: number; proposal_revision: number;
      }>();
    if (current?.run_id !== runId || current.brief !== brief || current.requested_by !== actor || current.proposal_revision !== revision) {
      throw new Error("proposal_conflict");
    }
  }

  async verify(id: string, recordId: string, requestId: string | null, revision: string, results: VerificationResult[], evidence: unknown, actor: number) {
    if (!evidence || typeof evidence !== "object" || !("head" in evidence) || evidence.head !== revision ||
        (requestId !== null) !== ("pullRequestNumber" in evidence)) throw new Error("proposal_conflict");
    await this.db.transaction(async db => {
      const row = await this.row(id, db);
      if (!row.accepted_revision || !["accepted","published","superseded"].includes(row.state)) throw new Error("proposal_conflict");
      const attempt = requestId ? await db.prepare(`SELECT r.status,d.document
        FROM workflow_proposal_attempts a JOIN workflow_runs r ON r.id=a.run_id
        JOIN workflow_proposal_revisions d ON d.proposal_id=a.proposal_id AND d.revision=a.proposal_revision
        WHERE a.proposal_id=? AND a.request_id=?`).bind(id,requestId).first<{ status: string; document: string }>() : null;
      if (requestId && attempt?.status !== "succeeded") throw new Error("proposal_conflict");
      const proposal = workflowProposalSchema.parse(JSON.parse(attempt?.document ?? row.document));
      if (proposal.kind !== "improvement-proposal" ||
          (!requestId && !["agent","workflow"].includes(proposal.target.kind)) ||
          results.length !== proposal.acceptanceCriteria.length || new Set(results.map(result => result.criterion)).size !== results.length ||
          results.some(result => result.criterion > proposal.acceptanceCriteria.length)) throw new Error("proposal_conflict");
      assertNoSecrets(JSON.stringify(results));
      const existing = await db.prepare(`SELECT implementation_revision,results,request_id FROM workflow_proposal_verifications
        WHERE id=? AND proposal_id=?`).bind(recordId, id).first<{ implementation_revision: string; results: string; request_id: string | null }>();
      if (existing) {
        if (existing.implementation_revision !== revision || existing.request_id !== requestId ||
            agentDigest(JSON.parse(existing.results)) !== agentDigest(results)) throw new Error("proposal_conflict");
        return;
      }
      await db.prepare(`INSERT INTO workflow_proposal_verifications
        (id,proposal_id,request_id,implementation_revision,results,evidence,reviewed_by) VALUES (?,?,?,?,?::jsonb,?::jsonb,?)`)
        .bind(recordId,id,requestId,revision,JSON.stringify(results),JSON.stringify(evidence),actor).run();
    });
    return this.detail(id);
  }
}
export type ProposalDetail = Awaited<ReturnType<WorkflowProposals["detail"]>>;
