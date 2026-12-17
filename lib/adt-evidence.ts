import {
  evidenceReferenceSchema, evidenceSourceSchema, type EvidenceReference, type EvidenceSource, type ResolvedEvidence,
} from "../adt-runtime/src/evidence-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { adtRunScope } from "./adt-data-scope.ts";
import { agentDigest } from "./agent-journal.ts";
import { NATIVE_ADT_TOOLS, type AdtDataTool } from "./adt-data-contract.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const records = (value: unknown) => Array.isArray(value) ? value.map(record) : [];

export function withObservedEvidence(tool: AdtDataTool, result: unknown, invocationId: string, now = new Date()) {
  const data = record(result);
  if (data.available === false) return result;
  const evidence: EvidenceReference[] = [];
  const add = (source: Omit<EvidenceSource, "version" | "observedAt" | "category" | "id" | "label"> &
    { id: unknown; label: unknown; category?: EvidenceSource["category"] }) => {
    const validated = evidenceSourceSchema.safeParse({ version: 1, category: "observation", observedAt: now.toISOString(), ...source });
    if (!validated.success || evidence.length >= 24) return;
    const reference = agentDigest([invocationId, validated.data]);
    if (!evidence.some(entry => entry.reference === reference)) evidence.push({ ...validated.data, reference });
  };
  const runReference = (run: RecordValue) => add({
    kind: "run", id: run.id, label: `Run ${run.id}`, runId: typeof run.id === "string" ? run.id : undefined,
    generation: typeof run.generation === "number" ? run.generation : undefined,
    revision: typeof run.workflowRevision === "string" ? run.workflowRevision : undefined,
  });
  switch (tool) {
    case "adt_resource_evidence": {
      const parsed = evidenceSourceSchema.safeParse(data.source);
      if (parsed.success) {
        const { version: _version, observedAt: _observedAt, ...source } = parsed.data;
        void _version;
        void _observedAt;
        add(source);
      }
      break;
    }
    case "adt_workflow_definition_read":
    case "adt_workflows_list":
    case "adt_workflow_read":
      for (const item of tool === "adt_workflows_list" ? records(data.results) : [data]) {
        if (typeof item.revision === "string") add({ kind: "workflow", id: item.id, label: item.name, revision: item.revision });
      }
      for (const agent of records(data.agents)) {
        if (typeof agent.revision === "string") add({ kind: "agent", id: agent.id, label: agent.name, revision: agent.revision });
      }
      break;
    case "adt_executions_list":
      records(data.results).forEach(runReference);
      break;
    case "adt_execution_read": {
      runReference(data);
      const runId = typeof data.id === "string" ? data.id : undefined;
      const generation = typeof data.generation === "number" ? data.generation : undefined;
      for (const attempt of records(data.attempts)) {
        if (typeof attempt.activationId !== "string" || typeof attempt.attempt !== "number") continue;
        add({ kind: "activation", id: attempt.activationId, label: `${attempt.stepId} attempt ${attempt.attempt}`,
          runId, generation: typeof attempt.generation === "number" ? attempt.generation : undefined,
          activationId: attempt.activationId, attempt: attempt.attempt });
      }
      for (const activation of records(data.agentProgress)) {
        if (typeof activation.model === "string" && typeof activation.provider === "string")
          add({ kind: "model", id: activation.model, label: `${activation.provider} / ${activation.model}`.slice(0, 160), runId,
            generation: typeof activation.generation === "number" ? activation.generation : undefined,
            activationId: typeof activation.activationId === "string" ? activation.activationId : undefined,
            attempt: typeof activation.attempt === "number" ? activation.attempt : undefined });
      }
      if (runId && generation && typeof data.workflowId === "string" && typeof data.workflowRevision === "string") {
        add({ kind: "workflow", id: data.workflowId, label: data.workflowId, revision: data.workflowRevision, runId, generation });
      }
      break;
    }
    case "adt_execution_metrics":
      for (const [index, cohort] of [data, record(data.comparison)].entries()) {
        if (typeof cohort.sampleSize === "number") add({ kind: "metrics", id: String(index + 1),
          category: "calculation", label: `Cohort ${index + 1} · ${cohort.sampleSize} Runs` });
      }
      break;
    case "adt_advisor_knowledge_search":
      for (const entry of data.available ? [data] : records(data.results)) {
        const metadata = record(entry.metadata);
        if (typeof entry.fileSha === "string" && typeof entry.revision === "string")
          add({ kind: "knowledge", id: metadata.id, label: metadata.title, revision: entry.fileSha, gitRevision: entry.revision });
      }
      break;
    case "adt_tool_execution_read":
      for (const item of records(data.results)) {
        if (typeof data.runId === "string" && typeof item.invocationId === "string")
          add({ kind: "tool", id: item.invocationId, label: "Recorded tool invocation", runId: data.runId,
            activationId: typeof item.activationId === "string" ? item.activationId : undefined });
      }
      break;
    case "adt_agent_prompt_read":
    case "adt_execution_content_read":
    case "adt_execution_errors_read":
      // An approved sensitive payload stays in its original access-controlled view.
      if (typeof data.runId === "string") runReference({ id: data.runId });
      break;
  }
  return evidence.length ? { ...data, evidence } : result;
}

function evidenceHref(source: EvidenceSource, scope: RunRepositoryContext) {
  if (source.runId) return `/workflows/runs/${encodeURIComponent(source.runId)}`;
  const id = encodeURIComponent(source.id);
  if (source.kind === "workflow") return `/workflows/definitions/${id}`;
  if (source.kind === "agent") return `/workflows/agents/${id}`;
  if (source.kind === "knowledge" && source.gitRevision)
    return `https://github.com/${encodeURIComponent(scope.owner)}/${encodeURIComponent(scope.repository)}/blob/${source.gitRevision}/advisor/knowledge/${id}.md`;
  if (source.kind === "commit") return `https://github.com/${encodeURIComponent(scope.owner)}/${encodeURIComponent(scope.repository)}/commit/${id}`;
  if (source.kind === "artifact") return `/artifacts/${id}`;
}

/** The journal records only granted reads. A claimed reference is resolved within its producing activation. */
export async function resolveObservedEvidence(
  db: PostgresWorkflowDatabase, scope: RunRepositoryContext, runId: string,
  origin: { nodeId: string; activationId: string } | undefined, references: readonly string[],
): Promise<ResolvedEvidence[]> {
  const requested = [...new Set(references)].slice(0, 48);
  if (!requested.length) return [];
  const verified = new Map<string, { source: EvidenceSource; href?: string }>();
  if (origin) {
    const repository = adtRunScope(scope, {}, "postgres");
    const calls = await db.prepare(`WITH source AS (
      SELECT c.id FROM agent_continuations c JOIN workflow_step_attempts a
        ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration AND a.attempt=c.attempt
      JOIN workflow_runs r ON r.id=c.run_id
      WHERE ${repository.sql} AND c.run_id=? AND c.node_id=? AND c.activation_id=? AND a.graph_activation_id=c.activation_id
        AND c.state='completed' AND a.status='succeeded'
      ORDER BY a.attempt DESC,c.generation DESC LIMIT 1
    ) SELECT i.id,i.result_json->'result'->'evidence' AS evidence FROM source
      JOIN agent_tool_invocations i ON i.continuation_id=source.id
      WHERE i.tool_key=ANY(?::text[]) AND i.state='completed' AND i.admission_id IS NOT NULL
        AND i.result_json->>'ok'='true' AND i.result_json->>'reconciled' IS DISTINCT FROM 'true'
      ORDER BY i.turn,i.ordinal LIMIT 24`)
      .bind(...repository.values, runId, origin.nodeId, origin.activationId, [...NATIVE_ADT_TOOLS]).all<{ id: string; evidence: string | null }>();
    for (const row of calls.results) {
      if (!row.evidence) continue;
      for (const value of records(JSON.parse(row.evidence))) {
        const parsed = evidenceReferenceSchema.safeParse(value);
        if (!parsed.success || !requested.includes(parsed.data.reference)) continue;
        const { reference, ...source } = parsed.data;
        if (agentDigest([row.id, source]) === reference) verified.set(reference, { source, href: evidenceHref(source, scope) });
      }
    }
  }
  return requested.map(reference => verified.has(reference)
    ? { status: "verified", reference, ...verified.get(reference)! }
    : { status: "unverifiable", reference });
}
