import type { PostgresWorkflowDatabase } from "./workflow-database.js";
import type { ModelStreamIdentity, ResponseDelta, ResponseStream, ResponseStreamBatch } from "./response-stream-contract.js";
import { postgresFailureCause, type PostgresFailureCause } from "./postgres.js";

type Admission = { run_id: string; generation: number; step_id: string; activation_id: string; iteration: number; attempt: number; fence: string };
const active = `r.workflow_generation=? AND r.status='running' AND r.cancel_requested_at IS NULL AND r.failure_code IS NULL
  AND r.execution_lease_until>clock_timestamp() AND a.status='starting' AND a.graph_activation_id IS NOT NULL`;
const visible = `EXISTS (SELECT 1 FROM json_array_elements(r.execution_plan_json->'nodes') node
    WHERE node->>'id'=a.step_id AND node->>'blockType'='agent' AND (
      node->'config'->>'responseVisibility'='visible' OR
      (r.execution_plan_json->>'terminalNodeId'=a.step_id AND node->'config'->>'responseVisibility' IS DISTINCT FROM 'hidden'
        AND EXISTS (SELECT 1 FROM conversation_turns t WHERE t.run_id=r.id))
    ))`;

// Inspect only durable execution evidence. A change in the projection is
// persisted before any cursor can observe it, outside the execution path.
const streamStates = `WITH evidence AS (
  SELECT s.*,s.generation<>r.workflow_generation OR s.updated_at<clock_timestamp()-interval '24 hours' AS expired,
    CASE
      WHEN s.state IN ('discarded','committed') THEN s.state
      WHEN EXISTS (SELECT 1 FROM agent_tool_invocations t WHERE t.continuation_id=c.id AND t.turn=s.model_turn)
        OR c.model_turns>s.model_turn
        OR EXISTS (SELECT 1 FROM workflow_step_attempts newer WHERE newer.run_id=s.run_id AND newer.step_id=s.node_id
          AND newer.graph_activation_id=s.activation_id AND newer.iteration=s.iteration AND newer.attempt>s.attempt)
        THEN 'discarded'
      WHEN r.status='succeeded' OR d.activation_id IS NOT NULL THEN 'committed'
      WHEN s.state='interrupted' OR r.cancel_requested_at IS NOT NULL OR r.failure_code IS NOT NULL
        OR r.status IN ('cancelling','cancelled','failed','rejected') OR a.status IS NULL
        OR a.status NOT IN ('starting','succeeded') OR c.state IN ('failed','cancelled','reconciliation')
        OR s.updated_at<clock_timestamp()-interval '20 minutes'
        OR a.status='starting' AND (r.status<>'running' OR s.execution_fence IS DISTINCT FROM r.execution_fence
          OR r.execution_lease_until IS NULL OR r.execution_lease_until<=clock_timestamp()) THEN 'interrupted'
      WHEN a.status='succeeded' OR c.state='completed' THEN 'settled'
      ELSE s.state
    END AS desired_state
  FROM workflow_runs r JOIN response_streams s ON s.run_id=r.id
  LEFT JOIN workflow_step_attempts a ON a.run_id=s.run_id AND a.step_id=s.node_id AND a.graph_activation_id=s.activation_id
    AND a.iteration=s.iteration AND a.attempt=s.attempt
  LEFT JOIN agent_continuations c ON c.run_id=s.run_id AND c.generation=s.generation AND c.node_id=s.node_id
    AND c.activation_id=s.activation_id AND c.iteration=s.iteration AND c.attempt=s.attempt
  LEFT JOIN LATERAL (SELECT DISTINCT activation_id FROM committed_workflow_displays(r.id)) d ON d.activation_id=s.activation_id
  WHERE r.id=?
)`;

export class ResponseStreams {
  constructor(private readonly db: PostgresWorkflowDatabase) {}

  async writer(key: string | ModelStreamIdentity, turn: number, credential: string, instructions: string,
    observeFailure?: (cause: PostgresFailureCause) => void) {
    const [runId, nodeId, iteration, attempt, extra] = typeof key === "string" ? key.split(":") : [];
    const byKey = typeof key === "string";
    if (byKey && (extra !== undefined || !/^[a-f0-9-]{36}$/i.test(runId) || !/^[a-z0-9-]{1,256}$/i.test(nodeId) ||
        !/^\d{1,6}$/.test(iteration) || !/^\d{1,6}$/.test(attempt))) return;
    const admission = await this.db.prepare(`SELECT r.id AS run_id,r.workflow_generation AS generation,a.step_id,
      a.graph_activation_id AS activation_id,a.iteration,a.attempt,r.execution_fence::text AS fence
      FROM workflow_runs r JOIN workflow_step_attempts a ON a.run_id=r.id
      ${byKey ? "" : "JOIN agent_continuations c ON c.run_id=r.id AND c.node_id=a.step_id AND c.iteration=a.iteration AND c.attempt=a.attempt"}
      WHERE ${active.replace("r.workflow_generation=?", byKey ? "true" : "r.workflow_generation=c.generation")}
      AND ${byKey ? "r.id=? AND a.step_id=? AND a.iteration=? AND a.attempt=?" :
        "c.id=? AND c.revision=? AND c.model_turns=? AND c.state='model_running' AND c.activation_id=a.graph_activation_id"}
      AND ${visible}`).bind(...(typeof key === "string" ? [runId, nodeId, Number(iteration), Number(attempt)] :
        [key.continuationId, key.revision, turn])).first<Admission>();
    if (!admission) return;

    let text = "";
    let updated = 0;
    let discarded = false;
    let failed = false;
    const { run_id, generation, step_id, activation_id, iteration: stepIteration, attempt: stepAttempt, fence } = admission;
    const forbidden = [credential, ...instructions.split("\n").filter(line => line.trim().length >= 24).slice(0, 32)].filter(Boolean);
    const safeText = () => {
      let value = text.replace(/[\uD800-\uDFFF\0]/gu, "").replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
        .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]");
      for (const secret of forbidden) {
        value = value.replaceAll(secret, "[redacted]");
        // Hold back a trailing partial credential or exact instruction until its next delta.
        for (let length = Math.min(secret.length - 1, value.length, 160); length > 0; length--) {
          if (value.endsWith(secret.slice(0, length))) { value = value.slice(0, -length); break; }
        }
      }
      const buffer = Buffer.from(value);
      let limit = Math.min(65_536, buffer.length);
      while ((buffer[limit] & 0xc0) === 0x80) limit--;
      return buffer.subarray(0, limit).toString("utf8");
    };
    const write = async (state: ResponseStream["state"]) => {
      if (failed || (!updated && !text)) return;
      const content = state === "discarded" ? "" : safeText();
      try {
        const result = await this.db.prepare(`INSERT INTO response_streams
          (run_id,generation,node_id,activation_id,iteration,attempt,model_turn,state,content,execution_fence)
          SELECT r.id,r.workflow_generation,a.step_id,a.graph_activation_id,a.iteration,a.attempt,?,?,?,r.execution_fence
          FROM workflow_runs r JOIN workflow_step_attempts a ON a.run_id=r.id
          WHERE ${active} AND r.id=? AND a.step_id=? AND a.iteration=? AND a.attempt=? AND a.graph_activation_id=?
            AND r.execution_fence=?::bigint
            AND NOT EXISTS (SELECT 1 FROM workflow_step_attempts newer WHERE newer.run_id=a.run_id AND newer.step_id=a.step_id
              AND newer.graph_activation_id=a.graph_activation_id AND newer.iteration=a.iteration AND newer.attempt>a.attempt)
            ${byKey ? "" : "AND EXISTS (SELECT 1 FROM agent_continuations c WHERE c.id=? AND c.revision=? AND c.state='model_running')"}
          FOR SHARE OF r
          ON CONFLICT (run_id,generation,activation_id,iteration,attempt,model_turn) DO UPDATE SET
            content=EXCLUDED.content,state=EXCLUDED.state,updated_at=clock_timestamp(),revision=EXCLUDED.revision
          WHERE response_streams.state='provisional' AND response_streams.execution_fence=EXCLUDED.execution_fence AND
            (response_streams.content,response_streams.state) IS DISTINCT FROM (EXCLUDED.content,EXCLUDED.state)`)
          .bind(turn, state, content, generation, run_id, step_id, stepIteration, stepAttempt, activation_id, fence,
            ...(typeof key === "string" ? [] : [key.continuationId, key.revision])).run();
        updated = Date.now();
        if (!result.meta.changes && state === "provisional" && !content) return;
      } catch (error) {
        failed = true;
        observeFailure?.(postgresFailureCause(error) ?? "postgres_query_failed");
      }
    };
    return {
      emit: async (event: ResponseDelta) => {
        if (discarded || failed) return;
        if (event.type === "discard") { discarded = true; await write("discarded"); text = ""; return; }
        if (text.length >= 65_536 || !event.delta) return;
        text += event.delta.slice(0, 65_536 - text.length);
        if (!updated || Date.now() - updated >= 400) await write("provisional");
      },
      settle: () => discarded ? Promise.resolve() : write("settled"),
      interrupt: () => discarded ? Promise.resolve() : write("interrupted"),
    };
  }

  async read(runId: string, after: number): Promise<ResponseStreamBatch> {
    const snapshot = async (db: PostgresWorkflowDatabase) => {
      const { results } = await db.prepare(`SELECT * FROM (
        ${streamStates}, head AS (
          SELECT EXISTS (SELECT 1 FROM evidence WHERE expired OR state<>desired_state) AS pending,
            GREATEST(COALESCE((SELECT max(revision) FROM evidence),0),
              COALESCE((SELECT revision FROM response_stream_prunes WHERE run_id=?),0)) AS cursor
        ), newest AS (
          SELECT DISTINCT ON (activation_id) * FROM evidence
          ORDER BY activation_id,iteration DESC,attempt DESC,model_turn DESC
        )
        SELECT head.*,s.activation_id AS "activationId",s.node_id AS "nodeId",s.generation,s.iteration,s.attempt,
          s.model_turn AS turn,s.revision,s.state,CASE WHEN s.state IN ('discarded','committed') THEN '' ELSE s.content END AS text
        FROM head LEFT JOIN LATERAL (
          SELECT * FROM newest WHERE head.cursor>? AND NOT head.pending ORDER BY revision DESC LIMIT 16
        ) s ON true
      ) snapshot ORDER BY revision`).bind(runId, runId, after).all<ResponseStream & { pending: boolean; cursor: number }>();
      return { pending: results[0].pending, cursor: results[0].cursor,
        entries: results.flatMap(({ activationId, nodeId, generation, iteration, attempt, turn, revision, state, text }) =>
          activationId === null ? [] : [{ activationId, nodeId, generation, iteration, attempt, turn, revision, state, text }]) };
    };
    let result = await snapshot(this.db);
    if (result.pending) result = await this.db.transaction(async db => {
      await db.prepare(`DELETE FROM response_streams s USING workflow_runs r WHERE s.run_id=r.id AND r.id=? AND
        (s.generation<>r.workflow_generation OR s.updated_at<clock_timestamp()-interval '24 hours')`).bind(runId).run();
      await db.prepare(`${streamStates}
        UPDATE response_streams s SET state=e.desired_state,
          content=CASE WHEN e.desired_state IN ('committed','discarded') THEN '' ELSE s.content END,
          revision=nextval('response_stream_revision'),updated_at=clock_timestamp()
        FROM evidence e WHERE s.run_id=e.run_id AND s.generation=e.generation AND s.activation_id=e.activation_id
          AND s.iteration=e.iteration AND s.attempt=e.attempt AND s.model_turn=e.model_turn AND NOT e.expired AND s.state<>e.desired_state`)
        .bind(runId).run();
      return snapshot(db);
    });
    if (result.pending || result.cursor <= after) return { revision: after, entries: [] };
    return { revision: result.cursor, entries: result.entries, snapshot: true };
  }

  async expire() {
    await this.db.prepare(`DELETE FROM response_streams WHERE ctid IN (SELECT ctid FROM response_streams
      WHERE updated_at<clock_timestamp()-interval '24 hours' ORDER BY updated_at LIMIT 1000)`).run();
    await this.db.prepare(`DELETE FROM execution_notifications WHERE id IN (SELECT id FROM execution_notifications
      WHERE created_at<clock_timestamp()-interval '45 days' ORDER BY created_at LIMIT 1000)`).run();
  }
}
