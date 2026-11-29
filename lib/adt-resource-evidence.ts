import { z } from "zod";
import type { WorkflowD1Database } from "./workflow-d1-storage.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import type { ArtifactWithRevision } from "./artifact-repository.ts";
import { adtRunScope } from "./adt-data-scope.ts";
import { adtDataArgumentSchemas } from "./adt-data-contract.ts";
import { evidenceSourceSchema } from "../adt-runtime/src/evidence-contract.ts";
import { readBoundedJson } from "./bounded-json.ts";

export type ResourceReaders = {
  artifact(id: string): Promise<ArtifactWithRevision | undefined>;
  git(path: string): Promise<Response>;
};

const uuid = z.uuid();
const gitSha = z.string().regex(/^[a-f0-9]{40,64}$/i);
export async function readAdtResourceEvidence(
  db: WorkflowD1Database, scope: RunRepositoryContext, input: unknown, readers?: ResourceReaders,
) {
  const { kind, id, runId } = adtDataArgumentSchemas.adt_resource_evidence.parse(input);
  const notFound = { available: false, reason: "not_found" } as const;
  const report = (source: Omit<z.input<typeof evidenceSourceSchema>, "version" | "observedAt" | "category">) =>
    ({ available: true, source: evidenceSourceSchema.parse({ version: 1, observedAt: new Date().toISOString(), category: "observation", ...source }) });

  if (kind === "artifact") {
    const value = await readers?.artifact(id);
    return value ? report({ kind, id, label: value.artifact.title.slice(0, 160), revision: value.currentFileSha }) : notFound;
  }
  if (kind === "commit" && !runId) {
    if (!gitSha.safeParse(id).success || !readers) return notFound;
    const response = await readers.git(`/git/commits/${id}`);
    if (!response.ok) return notFound;
    const commit = z.object({ sha: gitSha }).parse(await readBoundedJson(response, 128_000));
    return commit.sha === id ? report({ kind, id, label: `Commit ${id.slice(0, 12)}`, revision: id }) : notFound;
  }

  if (db.dialect !== "postgres") return notFound;
  const repository = adtRunScope(scope, {}, "postgres");
  if (kind === "conversation" || kind === "response") {
    if (!uuid.safeParse(id).success && kind === "conversation") return notFound;
    if (kind === "response" && !runId || runId && !uuid.safeParse(runId).success) return notFound;
    const turn = await db.prepare(`SELECT c.id AS conversation_id,t.id AS turn_id,r.id AS run_id,
      r.workflow_generation,r.workflow_revision FROM conversation_turns t
      JOIN conversations c ON c.id=t.conversation_id JOIN workflow_runs r ON r.id=t.run_id
      WHERE ${repository.sql} AND c.deleted_at IS NULL
        AND (?::text IS NULL OR r.id=?)
        AND (${kind === "conversation" ? "c.id::text=? OR t.id::text=?" :
          "EXISTS (SELECT 1 FROM committed_workflow_displays(r.id) d WHERE d.activation_id=?) OR (r.status='succeeded' AND r.id || ':output'=?)"})
      ORDER BY t.ordinal DESC LIMIT 1`).bind(...repository.values, runId ?? null, runId ?? null, id, id)
      .first<{ conversation_id: string; turn_id: string; run_id: string; workflow_generation: number; workflow_revision: string }>();
    if (!turn) return notFound;
    return report({ kind, id, label: kind === "response" ? "Committed response" : id === turn.turn_id ? "Conversation turn" : "Conversation",
      runId: turn.run_id, generation: turn.workflow_generation, revision: turn.workflow_revision });
  }
  if (kind === "verification") {
    if (!uuid.safeParse(id).success) return notFound;
    const row = await db.prepare(`SELECT v.implementation_revision,p.run_id,r.workflow_generation
      FROM workflow_proposal_verifications v JOIN workflow_proposals p ON p.id=v.proposal_id
      JOIN workflow_runs r ON r.id=p.run_id WHERE ${repository.sql} AND v.id=?::uuid`)
      .bind(...repository.values, id).first<{ implementation_revision: string; run_id: string; workflow_generation: number }>();
    return row ? report({ kind, id, label: "Recorded criterion review", revision: row.implementation_revision,
      runId: row.run_id, generation: row.workflow_generation }) : notFound;
  }
  if (!runId || !uuid.safeParse(runId).success || kind === "commit" && !gitSha.safeParse(id).success ||
      kind === "pull-request" && !/^\d{1,9}$/.test(id)) return notFound;
  const source = await db.prepare(`SELECT p.commit_sha,r.workflow_generation FROM workflow_managed_pull_requests p
    JOIN workflow_runs r ON r.id=p.run_id WHERE ${repository.sql} AND p.run_id=?
      AND ${kind === "commit" ? "p.commit_sha=?" : "p.pull_request_number=?"} LIMIT 1`)
    .bind(...repository.values, runId, kind === "pull-request" ? Number(id) : id)
    .first<{ commit_sha: string; workflow_generation: number }>();
  return source ? report({ kind, id, label: kind === "pull-request" ? `Recorded pull request #${id}` : `Recorded commit ${id.slice(0, 12)}`,
    revision: source.commit_sha, runId, generation: source.workflow_generation }) : notFound;
}
