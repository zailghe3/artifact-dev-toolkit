import type { PostgresWorkflowDatabase } from "./workflow-database.js";
import type { ModelStreamIdentity, ResponseDelta, ResponseStream, ResponseStreamBatch } from "./response-stream-contract.js";

type Admission = { run_id: string; generation: number; step_id: string; activation_id: string; iteration: number; attempt: number };
const active = `r.workflow_generation=? AND r.status='running' AND r.cancel_requested_at IS NULL AND r.failure_code IS NULL
  AND a.status='starting' AND a.graph_activation_id IS NOT NULL`;
const visible = `EXISTS (SELECT 1 FROM json_array_elements(r.execution_plan_json->'nodes') node
    WHERE node->>'id'=a.step_id AND node->>'blockType'='agent' AND (
      node->'config'->>'responseVisibility'='visible' OR
      (r.execution_plan_json->>'terminalNodeId'=a.step_id AND node->'config'->>'responseVisibility' IS DISTINCT FROM 'hidden'
        AND EXISTS (SELECT 1 FROM conversation_turns t WHERE t.run_id=r.id))
    ))`;

export class ResponseStreams {
  constructor(private readonly db: PostgresWorkflowDatabase) {}

  async writer(key: string | ModelStreamIdentity, turn: number, credential: string, instructions: string) {
    const [runId, nodeId, iteration, attempt, extra] = typeof key === "string" ? key.split(":") : [];
    const byKey = typeof key === "string";
    if (byKey && (extra !== undefined || !/^[a-f0-9-]{36}$/i.test(runId) || !/^[a-z0-9-]{1,256}$/i.test(nodeId) ||
        !/^\d{1,6}$/.test(iteration) || !/^\d{1,6}$/.test(attempt))) return;
    const admission = await this.db.prepare(`SELECT r.id AS run_id,r.workflow_generation AS generation,a.step_id,
      a.graph_activation_id AS activation_id,a.iteration,a.attempt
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
    const { run_id, generation, step_id, activation_id, iteration: stepIteration, attempt: stepAttempt } = admission;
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
          (run_id,generation,node_id,activation_id,iteration,attempt,model_turn,state,content)
          SELECT r.id,r.workflow_generation,a.step_id,a.graph_activation_id,a.iteration,a.attempt,?,?,?
          FROM workflow_runs r JOIN workflow_step_attempts a ON a.run_id=r.id
          WHERE ${active} AND r.id=? AND a.step_id=? AND a.iteration=? AND a.attempt=? AND a.graph_activation_id=?
            ${byKey ? "" : "AND EXISTS (SELECT 1 FROM agent_continuations c WHERE c.id=? AND c.revision=? AND c.state='model_running')"}
          ON CONFLICT (run_id,generation,activation_id,iteration,attempt,model_turn) DO UPDATE SET
            content=EXCLUDED.content,state=EXCLUDED.state,updated_at=clock_timestamp(),revision=EXCLUDED.revision
          WHERE response_streams.state='provisional' AND
            (response_streams.content,response_streams.state) IS DISTINCT FROM (EXCLUDED.content,EXCLUDED.state)`)
          .bind(turn, state, content, generation, run_id, step_id, stepIteration, stepAttempt, activation_id,
            ...(typeof key === "string" ? [] : [key.continuationId, key.revision])).run();
        updated = Date.now();
        if (!result.meta.changes && state === "provisional" && !content) return;
      } catch {
        // Presentation storage must not change the provider or Run outcome.
        failed = true;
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
    const rows = (await this.db.prepare(`SELECT newest.* FROM (
      SELECT DISTINCT ON (s.activation_id) s.activation_id AS "activationId",s.node_id AS "nodeId",
        s.generation,s.iteration,s.attempt,s.model_turn AS turn,s.revision,
        CASE WHEN r.status='succeeded' OR EXISTS (SELECT 1 FROM committed_workflow_displays(r.id) d WHERE d.activation_id=s.activation_id)
          THEN 'committed' WHEN s.state='discarded' THEN 'discarded'
          WHEN r.status IN ('failed','cancelled','rejected','cancelling') OR a.status IN ('failed','cancelled')
            OR s.updated_at < clock_timestamp()-interval '20 minutes' THEN 'interrupted' ELSE s.state END AS state,
        s.content AS text
      FROM response_streams s JOIN workflow_runs r ON r.id=s.run_id AND r.workflow_generation=s.generation
      JOIN workflow_step_attempts a ON a.run_id=s.run_id AND a.step_id=s.node_id AND a.iteration=s.iteration AND a.attempt=s.attempt
      WHERE s.run_id=? ORDER BY s.activation_id,s.iteration DESC,s.attempt DESC,s.model_turn DESC
    ) newest WHERE revision>? ORDER BY revision LIMIT 16`).bind(runId, after).all<ResponseStream>()).results;
    const entries = rows.map(row => ({ ...row, text: row.state === "committed" || row.state === "discarded" ? "" : row.text }));
    return { revision: entries.at(-1)?.revision ?? after, entries };
  }

  async expire() {
    await this.db.prepare(`DELETE FROM response_streams WHERE ctid IN (SELECT ctid FROM response_streams
      WHERE updated_at<clock_timestamp()-interval '24 hours' ORDER BY updated_at LIMIT 1000)`).run();
    await this.db.prepare(`DELETE FROM execution_notifications WHERE id IN (SELECT id FROM execution_notifications
      WHERE created_at<clock_timestamp()-interval '45 days' ORDER BY created_at LIMIT 1000)`).run();
  }
}
