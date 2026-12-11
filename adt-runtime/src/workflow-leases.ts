import type { Pool, PoolClient } from "pg";
import { unfinishedDelegationCleanup } from "./agent-team-state.js";

export type WorkflowLease = { id: string; generation: number; fence: string; failures: number; diagnostics?: string };

const LEASE_MS = 40_000;
export const WORKFLOW_HEARTBEAT_MS = 10_000;

export class WorkflowLeaseLost extends Error {
  constructor() { super("workflow_lease_lost"); }
}

export function workflowLeases(pool: Pool) {
  return {
    async claim(): Promise<WorkflowLease | undefined> {
      const result = await pool.query<WorkflowLease>(`WITH due AS (
        SELECT id FROM workflow_runs
        WHERE (status IN ('queued','running','waiting_approval','cancelling') OR
          (status IN ('failed','cancelled','succeeded','rejected') AND ${unfinishedDelegationCleanup("workflow_runs")}))
          AND execution_scheduled_at <= clock_timestamp()
          AND (execution_lease_until IS NULL OR execution_lease_until <= clock_timestamp())
        ORDER BY execution_scheduled_at, id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE workflow_runs AS r SET execution_fence = execution_fence + 1,
        execution_lease_until = clock_timestamp() + $1::integer * interval '1 millisecond'
      FROM due WHERE r.id = due.id
      RETURNING r.id, r.workflow_generation AS generation, r.execution_fence::text AS fence,
        r.execution_failures AS failures, r.orchestration_diagnostics_json::text AS diagnostics`, [LEASE_MS]);
      return result.rows[0];
    },
    async guard(client: PoolClient, lease: WorkflowLease) {
      const row = await client.query(`SELECT 1 FROM workflow_runs
        WHERE id=$1 AND workflow_generation=$2 AND execution_fence=$3
          AND execution_lease_until > clock_timestamp() FOR UPDATE`, [lease.id, lease.generation, lease.fence]);
      if (row.rowCount !== 1) throw new WorkflowLeaseLost();
    },
    async renew(lease: WorkflowLease) {
      const result = await pool.query(`UPDATE workflow_runs SET
        execution_lease_until = clock_timestamp() + $4::integer * interval '1 millisecond'
        WHERE id=$1 AND workflow_generation=$2 AND execution_fence=$3
          AND execution_lease_until > clock_timestamp()`, [lease.id, lease.generation, lease.fence, LEASE_MS]);
      if (result.rowCount !== 1) throw new WorkflowLeaseLost();
    },
    async release(lease: WorkflowLease, delayMs: number, failures = 0, diagnostics?: string) {
      await pool.query(`UPDATE workflow_runs SET execution_lease_until=NULL,
        execution_scheduled_at=CASE WHEN $5=0 AND status='waiting_approval' AND EXISTS (
          SELECT 1 FROM workflow_approvals a WHERE a.run_id=workflow_runs.id AND a.workflow_generation=workflow_runs.workflow_generation
            AND a.status='responded' AND a.consumed_at IS NULL
        ) THEN clock_timestamp() ELSE clock_timestamp() + $4::integer * interval '1 millisecond' END, execution_failures=$5,
        orchestration_diagnostics_json=CASE
          WHEN $6::json IS NOT NULL AND status IN ('queued','running','waiting_approval','cancelling') THEN $6::json
          WHEN $5=0 AND status IN ('queued','running','waiting_approval','cancelling')
            AND orchestration_diagnostics_json->>'stage'='runtime_scheduler' THEN NULL
          ELSE orchestration_diagnostics_json END
        WHERE id=$1 AND workflow_generation=$2 AND execution_fence=$3
          AND execution_lease_until > clock_timestamp()`, [lease.id, lease.generation, lease.fence, delayMs, failures, diagnostics ?? null]);
    },
    async wake(id: string) {
      await pool.query("UPDATE workflow_runs SET execution_scheduled_at=clock_timestamp() WHERE id=$1", [id]);
    },
  };
}
