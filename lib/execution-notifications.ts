import { ADVISOR_WORKFLOW_ID } from "../adt-runtime/src/conversation-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { ExecutionNotification, NotificationPage, NotificationUpdate } from "../adt-runtime/src/execution-notification-contract.ts";
import { hasToolRole } from "./agent-tool-roles.ts";
import type { RunRepositoryContext } from "./workflow-storage.ts";

export class ExecutionNotifications {
  constructor(private readonly db: PostgresWorkflowDatabase, private readonly scope: RunRepositoryContext,
    private readonly actor: { githubId: number; login: string }, private readonly env: Record<string, string | undefined>) {}

  private projection() {
    const scope = this.scope;
    return {
      source: `FROM execution_notifications n JOIN workflow_runs r ON r.id=n.run_id
        WHERE n.repository_id=? AND lower(r.repository_context_json->>'owner')=?
          AND lower(r.repository_context_json->>'repository')=? AND r.repository_context_json->>'branch'=?
          AND r.repository_context_json->>'root'=? AND r.repository_context_json->>'installationId'=?
          AND n.created_at>=clock_timestamp()-interval '45 days'
          AND (n.recipient_id=? OR (n.kind='tool-review' AND ? AND (json_array_length(n.reviewers_json)=0
            OR EXISTS (SELECT 1 FROM json_array_elements_text(n.reviewers_json) name WHERE name=?))))`,
      arguments: [scope.repositoryId, scope.owner.toLowerCase(), scope.repository.toLowerCase(), scope.branch, scope.root,
        String(scope.installationId), this.actor.githubId, hasToolRole(this.actor.login, "approver", this.env), this.actor.login.toLowerCase()],
    };
  }

  async list(before?: number): Promise<NotificationPage> {
    const { source, arguments: scope } = this.projection();
    const [page, unread] = await Promise.all([
      this.db.prepare(`WITH visible AS (SELECT n.* ${source} AND n.id<? ORDER BY n.id DESC LIMIT 31)
        SELECT n.id,n.kind,n.run_id AS "runId",n.generation,n.created_at AS "createdAt",
          (state.notification_id IS NOT NULL) AS read,
          CASE WHEN n.kind='human-review' THEN NOT COALESCE(a.status='pending' AND r.status='waiting_approval'
            AND a.workflow_generation=r.workflow_generation AND r.cancel_requested_at IS NULL,false)
            WHEN n.kind='tool-review' THEN NOT COALESCE(tool.status='pending' AND tool.expires_at>extract(epoch FROM clock_timestamp())*1000
              AND n.generation=r.workflow_generation AND r.status IN ('running','waiting_approval') AND r.cancel_requested_at IS NULL,false)
            ELSE false END AS resolved,
          c.id AS "conversationId", CASE WHEN c.id IS NOT NULL THEN t.id END AS "turnId",
          CASE WHEN a.interaction_version IS NOT NULL THEN a.request_id END AS "sectionId",
          COALESCE(c.target_kind='workflow' AND c.target_id=COALESCE(settings.settings_json->>'workflowId',?),false) AS advisor
        FROM visible n JOIN workflow_runs r ON r.id=n.run_id
        LEFT JOIN execution_notification_reads state ON state.notification_id=n.id AND state.user_id=?
        LEFT JOIN workflow_approvals a ON n.kind='human-review' AND a.request_id=n.subject_id
        LEFT JOIN agent_tool_approvals tool ON n.kind='tool-review' AND tool.id=n.subject_id
        LEFT JOIN conversation_turns t ON t.run_id=n.run_id
        LEFT JOIN conversations c ON c.id=t.conversation_id AND c.deleted_at IS NULL
        LEFT JOIN advisor_settings settings ON settings.repository_id=n.repository_id
        ORDER BY n.id DESC`).bind(...scope, before ?? Number.MAX_SAFE_INTEGER, ADVISOR_WORKFLOW_ID, this.actor.githubId).all<ExecutionNotification>(),
      this.db.prepare(`SELECT count(*) AS total FROM (SELECT n.id ${source} AND NOT EXISTS
        (SELECT 1 FROM execution_notification_reads s WHERE s.notification_id=n.id AND s.user_id=?) LIMIT 1000) unread`)
        .bind(...scope, this.actor.githubId).first<{ total: number }>(),
    ]);
    return { items: page.results.slice(0, 30), unread: unread?.total ?? 0,
      before: page.results.length > 30 ? page.results[29].id : null };
  }

  async update(input: NotificationUpdate) {
    const { source, arguments: scope } = this.projection();
    if (input.action === "mark" && !input.read) {
      await this.db.prepare(`DELETE FROM execution_notification_reads WHERE user_id=? AND notification_id IN (
        SELECT n.id ${source} AND n.id=?)`).bind(this.actor.githubId, ...scope, input.id).run();
    } else {
      await this.db.prepare(`INSERT INTO execution_notification_reads (notification_id,user_id)
        SELECT n.id,? ${source} ${input.action === "mark" ? "AND n.id=?" : ""} ON CONFLICT DO NOTHING`)
        .bind(this.actor.githubId, ...scope, ...(input.action === "mark" ? [input.id] : [])).run();
    }
    return { updated: true };
  }
}
