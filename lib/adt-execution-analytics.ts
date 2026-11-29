import type { WorkflowD1Database } from "./workflow-d1-storage.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";
import { adtRunScope } from "./adt-data-scope.ts";
import { executionStatus } from "./adt-data-contract.ts";

const dayMs = 86_400_000;
const maximumRuns = 5_000;
const terminalStatuses = ["succeeded", "failed", "cancelled", "rejected"] as const;

export type ExecutionCohort = {
  workflowId?: string;
  workflowRevision?: string;
  agentId?: string;
  agentRevision?: string;
  provider?: string;
  model?: string;
  status?: string;
  failureCategory?: string;
  activationId?: string;
  attempt?: number;
  createdAfter?: string;
  createdBefore?: string;
};

type Counts = Record<string, number>;

export async function executionAnalytics(
  db: WorkflowD1Database, context: RunRepositoryContext, filters: ExecutionCohort,
  observedAt = new Date(),
) {
  const end = filters.createdBefore ?? observedAt.toISOString();
  const start = filters.createdAfter ?? new Date(Date.parse(end) - 30 * dayMs).toISOString();
  if (Date.parse(start) >= Date.parse(end) || Date.parse(end) - Date.parse(start) > 366 * dayMs) {
    throw new Error("analytics_time_range_invalid");
  }

  const scope = adtRunScope(context, { ...filters, createdAfter: start, createdBefore: end }, "postgres");
  const runValues = [...scope.values];
  let runWhere = scope.sql;
  if (filters.workflowRevision) {
    runWhere += " AND r.workflow_revision=?";
    runValues.push(filters.workflowRevision);
  }
  // Match executionSettings by physical node ID. A Runner uses its Agent's optional model.
  const connection = "(r.connection_snapshots_json->a.connection_key)";
  const options = "(r.agent_snapshots_json->a.agent_id->'adapterOptions')";
  const adapter = `${connection}->>'adapter'`;
  const provider = `COALESCE(c.provider,${adapter})`;
  const model = `COALESCE(c.model,CASE WHEN ${adapter}='codex-runner' THEN ${options}->>'model'
    WHEN ${adapter} IS NOT NULL THEN COALESCE(o.settings->>'model',${connection}->>'defaultModel') END)`;
  const reasoning = `COALESCE(o.settings->>'reasoningEffort',${options}->>'reasoningEffort')`;
  const verbosity = `COALESCE(o.settings->>'verbosity',${options}->>'verbosity')`;
  const attemptFields = [
    ["agentId", "a.agent_id"], ["agentRevision", "r.agent_revisions_json->>a.agent_id"],
    ["activationId", "a.graph_activation_id"], ["attempt", "a.attempt"], ["provider", provider], ["model", model],
  ] as const;
  const attemptMatches = attemptFields.filter(([key]) => filters[key] !== undefined);
  const attemptWhere = attemptMatches.map(([, expression]) => `(${expression})=?`);
  const attemptValues: unknown[] = attemptMatches.map(([key]) => filters[key]);
  if (filters.failureCategory) {
    attemptWhere.push("COALESCE(a.failure_category,r.failure_code)=?");
    attemptValues.push(filters.failureCategory);
  }
  const attemptsRequired = attemptMatches.length > 0;
  // Filter before applying the cohort limit so a sparse match can fill its own sample.
  const match = [
    ...attemptWhere, "a.run_id=r.id",
  ].join(" AND ");
  const observedAttempt = `LEFT JOIN LATERAL (
      SELECT provider,model,model_turns,tool_executions,tokens_used,usage_reports
      FROM agent_continuations c WHERE c.run_id=a.run_id AND c.node_id=a.step_id
        AND c.iteration=a.iteration AND c.attempt=a.attempt ORDER BY c.generation DESC LIMIT 1
    ) c ON true LEFT JOIN LATERAL (
      SELECT settings FROM json_array_elements(r.execution_overrides) AS overrides(settings)
      WHERE settings->>'nodeId'=a.step_id LIMIT 1
    ) o ON true`;
  let matchRuns = "";
  const matchValues: unknown[] = [];
  if (attemptsRequired || filters.failureCategory) {
    if (!attemptsRequired && filters.failureCategory) {
      matchRuns = " AND (r.failure_code=? OR ";
      matchValues.push(filters.failureCategory);
    } else matchRuns = " AND ";
    matchRuns += `EXISTS (SELECT 1 FROM workflow_step_attempts a ${observedAttempt} WHERE ${match})`;
    if (!attemptsRequired && filters.failureCategory) matchRuns += ")";
    matchValues.push(...attemptValues);
  }

  const row = await db.prepare(`WITH candidates AS MATERIALIZED (
    SELECT r.id,r.workflow_id,r.workflow_revision,r.status,r.created_at,r.started_at,r.completed_at,
      r.failure_code,r.agent_revisions_json,r.agent_snapshots_json,r.connection_snapshots_json,r.execution_overrides
    FROM workflow_runs r WHERE ${runWhere}${matchRuns}
    ORDER BY r.created_at DESC,r.id DESC LIMIT ${maximumRuns + 1}
  ), cohort AS MATERIALIZED (
    SELECT * FROM candidates ORDER BY created_at DESC,id DESC LIMIT ${maximumRuns}
  ), attempts AS MATERIALIZED (
    SELECT r.id AS run_id,a.step_id,a.iteration,a.attempt,a.agent_id,r.agent_revisions_json->>a.agent_id AS agent_revision,
      a.status,a.failure_category,a.started_at,a.completed_at,${provider} AS provider,${model} AS model,
      ${reasoning} AS reasoning_effort,${verbosity} AS verbosity,
      CASE WHEN c.model IS NOT NULL THEN 'provider-journal' WHEN ${model} IS NOT NULL THEN 'frozen-settings' ELSE 'unavailable' END AS model_source,
      c.model_turns,c.tool_executions,c.tokens_used,c.usage_reports
    FROM cohort r JOIN workflow_step_attempts a ON a.run_id=r.id
    ${observedAttempt} WHERE ${match}
  ), wait_spans AS (
    SELECT a.run_id,a.requested_at AS waiting_from,COALESCE(a.responded_at,a.approved_at,r.completed_at) AS waiting_to
    FROM workflow_approvals a JOIN cohort r ON r.id=a.run_id
    UNION ALL
    SELECT c.run_id,to_timestamp(a.created_at/1000.0),COALESCE(to_timestamp(a.decided_at/1000.0),
      LEAST(to_timestamp(a.expires_at/1000.0),r.completed_at))
    FROM cohort r JOIN agent_continuations c ON c.run_id=r.id
    JOIN agent_tool_invocations i ON i.continuation_id=c.id
    JOIN agent_tool_approvals a ON a.invocation_id=i.id
  ), wait_ranges AS (
    SELECT r.id,range_agg(tstzrange(GREATEST(w.waiting_from,r.started_at),LEAST(w.waiting_to,r.completed_at),'[)')) AS spans
    FROM cohort r JOIN wait_spans w ON w.run_id=r.id
    WHERE r.started_at IS NOT NULL AND r.completed_at IS NOT NULL AND w.waiting_to IS NOT NULL
      AND GREATEST(w.waiting_from,r.started_at)<LEAST(w.waiting_to,r.completed_at)
    GROUP BY r.id
  ), timings AS (
    SELECT extract(epoch FROM r.completed_at-r.started_at)*1000 AS duration,
      COALESCE((SELECT sum(extract(epoch FROM upper(span)-lower(span))*1000) FROM unnest(w.spans) span),0) AS waiting
    FROM cohort r LEFT JOIN wait_ranges w ON w.id=r.id WHERE r.completed_at>=r.started_at
  )
  SELECT (SELECT count(*) FROM cohort) AS runs,(SELECT count(*) FROM candidates)>${maximumRuns} AS truncated,
    (SELECT json_object_agg(status,total) FROM (SELECT status,count(*) total FROM cohort GROUP BY status) s) AS statuses,
    (SELECT json_object_agg(status,total) FROM (SELECT status,count(*) total FROM attempts GROUP BY status) s) AS attempt_statuses,
    (SELECT count(DISTINCT (run_id,step_id,iteration)) FROM attempts) AS activations,
    (SELECT count(*) FROM attempts) AS attempts,(SELECT count(*) FROM attempts WHERE attempt>1) AS retries,
    (SELECT json_object_agg(failure_category,total) FROM (SELECT failure_category,count(*) total FROM attempts
      WHERE failure_category IS NOT NULL GROUP BY failure_category ORDER BY total DESC,failure_category LIMIT 12) s) AS failures,
    (SELECT json_agg(s) FROM (SELECT workflow_id AS "workflowId",workflow_revision AS "workflowRevision",count(*) AS runs
      FROM cohort GROUP BY workflow_id,workflow_revision ORDER BY runs DESC,workflow_id,workflow_revision LIMIT 12) s) AS workflows,
    (SELECT json_agg(s) FROM (SELECT agent_id AS "agentId",agent_revision AS "agentRevision",provider,model,
      model_source AS "modelSource",reasoning_effort AS "configuredReasoningEffort",verbosity AS "configuredVerbosity",count(*) AS attempts,
      sum(tool_executions) AS "recordedToolExecutions" FROM attempts
      GROUP BY agent_id,agent_revision,provider,model,model_source,reasoning_effort,verbosity
      ORDER BY attempts DESC,agent_id,agent_revision,provider,model,model_source,reasoning_effort,verbosity LIMIT 12) s) AS configurations,
    (SELECT count(*) FROM attempts WHERE model_turns IS NOT NULL) AS journaled_attempts,
    (SELECT count(*) FROM attempts WHERE usage_reports>0 OR tokens_used>0) AS attempts_with_usage,
    (SELECT sum(tokens_used) FROM attempts WHERE usage_reports>0 OR tokens_used>0) AS recorded_tokens,
    (SELECT sum(tool_executions) FROM attempts) AS recorded_tools,
    (SELECT count(*) FROM timings) AS duration_count,
    (SELECT avg(duration) FROM timings) AS mean_duration,
    (SELECT percentile_cont(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY duration) FROM timings) AS percentiles,
    (SELECT sum(waiting) FROM timings) AS wait_total,
    (SELECT avg(duration-waiting) FROM timings) AS mean_effective`)
    .bind(...runValues, ...matchValues, ...attemptValues).first<{
      runs: number; truncated: boolean; statuses: string | null; attempt_statuses: string | null;
      activations: number; attempts: number; retries: number; failures: string | null;
      workflows: string | null; configurations: string | null; journaled_attempts: number;
      attempts_with_usage: number; recorded_tokens: number | null; recorded_tools: number | null;
      duration_count: number; mean_duration: number | null; percentiles: number[] | null;
      wait_total: number | null; mean_effective: number | null;
    }>();
  if (!row) throw new Error("analytics_unavailable");
  const byStatus = JSON.parse(row.statuses ?? "{}") as Counts;
  const terminalCount = terminalStatuses.reduce((count, status) => count + (byStatus[status] ?? 0), 0);
  return {
    window: { createdAfter: new Date(start).toISOString(), createdBefore: new Date(end).toISOString(), observedAt: observedAt.toISOString() },
    filters, sampleSize: row.runs, truncated: row.truncated, sampleOrder: "newest_first",
    statuses: Object.fromEntries(executionStatus.options.map(status => [status, byStatus[status] ?? 0])),
    ratesAmongTerminalRuns: Object.fromEntries(terminalStatuses.map(status => [status, terminalCount ? (byStatus[status] ?? 0) / terminalCount : null])),
    terminalCount, activations: row.activations, attempts: row.attempts, retries: row.retries,
    attemptStatuses: JSON.parse(row.attempt_statuses ?? "{}") as Counts,
    failureCategories: JSON.parse(row.failures ?? "{}") as Counts,
    workflowRevisions: JSON.parse(row.workflows ?? "[]") as unknown[],
    effectiveConfigurations: JSON.parse(row.configurations ?? "[]") as unknown[],
    durationSampleSize: row.duration_count, meanCompletedDurationMs: row.mean_duration,
    durationPercentilesMs: row.duration_count >= 2 && row.percentiles
      ? { p50: row.percentiles[0], p90: row.percentiles[1], p99: row.percentiles[2] } : null,
    recordedHumanWaitMs: row.wait_total, meanDurationExcludingRecordedHumanWaitMs: row.mean_effective,
    tools: { recordedExecutions: row.recorded_tools, journaledAttempts: row.journaled_attempts },
    tokens: { available: row.recorded_tokens !== null, recordedTotal: row.recorded_tokens, attemptsWithUsage: row.attempts_with_usage,
      coverage: "provider-reported journal data only" },
    cost: { available: false, reason: "pricing_not_configured" },
    limitations: [
      "Durations cover Runs with recorded start and completion. Human wait covers recorded Workflow interactions and tool approvals; other pauses may remain.",
      "Models come from the provider journal when available, or from frozen Agent and Connection settings with recorded per-node overrides. Reasoning effort and verbosity are configured values. Missing settings are shown as null. Usage may be partial.",
      "The twelve most frequent configuration and failure groups are shown. Cohorts can differ in inputs, configuration and Workflow composition.",
    ],
  };
}
