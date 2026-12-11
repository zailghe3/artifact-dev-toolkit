import { runFileDeliverables } from "./file-execution.ts";
import { parseStoredOperationDiagnostics, workflowOperationDiagnosticSchema } from "./workflow-operation-diagnostics.ts";
import { executionOverridesSchema } from "../adt-runtime/src/conversation-execution-contract.ts";
import { MAX_CONVERSATION_REFERENCES, referencePartSchema, type ConversationReference, type ReferenceOption, type ResolvedReference } from "../adt-runtime/src/conversation-reference-contract.ts";
import { MAX_CONVERSATION_INPUT_BYTES, MAX_EXACT_TURNS, type ConversationCursor, type ConversationFilters, type ConversationFork,
  type ConversationPreferences, type ConversationSubmission, type ConversationTarget } from "../adt-runtime/src/conversation-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { agentDigest } from "./agent-journal.ts";
import { CONVERSATION_CONTEXT_LOOKBACK, CONVERSATION_SUMMARY_BATCH_SIZE, CONVERSATION_CONTEXT_VERSION, utf8Prefix,
  type ConversationContextMetadata, type HistoryExchange, type StoredConversationContext } from "./conversation-context.ts";
import { isTerminalTurn, type ConversationDetail, type ConversationLaunch, type ConversationList, type ConversationSummary } from "./conversation-types.ts";
import { agentFailureEvidence, parseJournaledAgentFailure } from "./workflow-agent-diagnostics.ts";
import { D1WorkflowApprovalStore } from "./workflow-approvals.ts";
import { D1WorkflowRunStorage } from "./workflow-d1-storage.ts";
import { WorkflowRunContent } from "./workflow-run-content.ts";
import { WorkflowInteractions } from "./workflow-interactions.ts";
import { workflowInteractionPassages } from "./workflow-interaction-passages.ts";
import { WorkflowResponseActions } from "./workflow-response-actions.ts";
import { manualRetryEligibility, type RunDetail, type RunRepositoryContext, type RunStatus, type WorkflowRun } from "./workflow-storage.ts";

type ConversationRow = {
  id: string; title: string; target_kind: ConversationTarget["kind"]; target_id: string;
  created_at: string; updated_at: string;
  creator_id: number | null; source_id: string | null; source_turn_id: string | null; source_generation: number | null;
  inherited_through: number | null; lineage_depth: number; fork_mode: ConversationFork["mode"] | null;
  pinned?: boolean; archived?: boolean; category?: string | null; execution_settings?: string | null; status?: RunStatus;
};
type TurnHead = { id: string; ordinal: number; conversation_id: string; run_id: string; workflow_generation: number; status: RunStatus; context_json: string };
type TurnRow = TurnHead & {
  agent_orchestration: boolean;
  message: string; created_at: string; target_name: string; definition_digest: string; previous_definition_digest: string | null;
  failure_message: string | null; agent_failure_json: string | null; failure_diagnostics_json: string | null; final_output: string | null; final_external_url: string | null; interactive: boolean; execution_overrides: string | null;
};
type HistoryRow = Omit<HistoryExchange, "sections"> & { run_id: string };

const LIST_LIMIT = 40;
const TURNS_PER_PAGE = 6;

function view(row: ConversationRow, actorId?: number): ConversationSummary {
  return { id: row.id, title: row.title, target: { kind: row.target_kind, id: row.target_id },
    createdAt: row.created_at, updatedAt: row.updated_at,
    preferences: { pinned: row.pinned ?? false, archived: row.archived ?? false, category: row.category ?? null,
      settings: row.execution_settings ? executionOverridesSchema.parse(JSON.parse(row.execution_settings)) : undefined },
    status: row.status, canDelete: actorId !== undefined && row.creator_id === actorId };
}

function requestDigest(submission: ConversationSubmission) {
  return agentDigest({ ...submission, exactTurnIds: [...submission.exactTurnIds].sort() });
}

function historicalSelections(fork: NonNullable<ConversationSubmission["fork"]>, original: StoredConversationContext) {
  const previous = original.version === CONVERSATION_CONTEXT_VERSION ? original : undefined;
  const references = previous?.references ?? [];
  const files = previous?.files ?? [];
  const removedFiles = fork.mode === "edit" ? fork.removeFiles ?? [] : [];
  if (removedFiles.some(id => !files.some(file => file.id === id))) throw new Error("conversation_branch_unavailable");
  const exactTurnIds = previous?.requestedExactTurnIds ?? [];
  const removeReferences = fork.mode === "edit" ? fork.removeReferences ?? [] : [];
  const removeExactTurns = fork.mode === "edit" ? fork.removeExactTurns ?? [] : [];
  if (removeReferences.some(index => index >= references.length) || removeExactTurns.some(id => !exactTurnIds.includes(id)))
    throw new Error("conversation_branch_unavailable");
  return { files: files.filter(file => !removedFiles.includes(file.id)), references: references.filter((_, index) => !removeReferences.includes(index)),
    exactTurnIds: exactTurnIds.filter(id => !removeExactTurns.includes(id)),
    incomplete: !previous || previous.historicalContextIncomplete === true };
}

function definitionDigest(run: WorkflowRun) {
  return agentDigest({ workflow: run.workflowRevision, policy: run.executionPolicy ?? null,
    dependencies: run.compositionSnapshot?.dependencies.map(item => [item.workflowId, item.revision]) ?? [],
    agents: run.agentRevisions, prompts: Object.fromEntries(Object.entries(run.agentSnapshots)
      .map(([id, agent]) => [id, agentDigest(agent.masterPrompt)])),
    connections: Object.fromEntries(Object.entries(run.connectionSnapshots)
      .map(([key, connection]) => [key, connection.repositoryRevision ?? null])),
  });
}

export class ConversationStore {
  private readonly scope: string;
  constructor(private readonly db: PostgresWorkflowDatabase, private readonly repository: RunRepositoryContext, private readonly actorId?: number) {
    this.scope = agentDigest({ ...repository, owner: repository.owner.toLowerCase(), repository: repository.repository.toLowerCase() });
  }

  private get(id: string) {
    return this.db.prepare(`SELECT c.*,p.pinned,p.archived,p.category,p.execution_settings FROM conversations c
      LEFT JOIN conversation_preferences p ON p.conversation_id=c.id AND p.user_id=?
      WHERE c.id=? AND c.repository_id=? AND c.repository_scope=? AND c.deleted_at IS NULL`)
      .bind(this.actorId ?? null, id, this.repository.repositoryId, this.scope).first<ConversationRow>();
  }

  private head(id: string, through = 2_147_483_647) {
    return this.db.prepare(`SELECT t.id,t.ordinal,t.conversation_id,t.run_id,t.context_json,r.status,r.workflow_generation
      FROM conversation_timeline(?) t JOIN workflow_runs r ON r.id=t.run_id
      WHERE t.ordinal<=? ORDER BY t.ordinal DESC LIMIT 1`).bind(id, through).first<TurnHead>();
  }

  private async forkPoint(fork: ConversationFork) {
    const source = await this.get(fork.sourceId);
    if (!source) throw new Error("conversation_not_found");
    if (source.lineage_depth >= 32) throw new Error("conversation_branch_limit");
    const point = await this.db.prepare(`SELECT t.ordinal,t.message,t.context_json,r.workflow_generation,r.status
      FROM conversation_timeline(?) t JOIN workflow_runs r ON r.id=t.run_id WHERE t.id=?`)
      .bind(source.id, fork.point.id).first<{ ordinal: number; message: string; context_json: string; workflow_generation: number; status: RunStatus }>();
    if (!point || point.workflow_generation !== fork.point.generation ||
        (point.status !== "succeeded" && (point.status !== "rejected" || fork.mode === "regenerate")))
      throw new Error("conversation_branch_unavailable");
    return { source, point, through: point.ordinal - (fork.mode === "branch" ? 0 : 1) };
  }

  async branch(id: string, fork: ConversationFork) {
    return this.db.transaction(async db => {
      const store = new ConversationStore(db, this.repository, this.actorId);
      const existing = await store.get(id);
      if (existing) {
        if (existing.creator_id !== this.actorId || existing.source_id !== fork.sourceId ||
            existing.source_turn_id !== fork.point.id || existing.source_generation !== fork.point.generation ||
            existing.fork_mode !== "branch") throw new Error("workflow_idempotency_conflict");
        return view(existing, this.actorId);
      }
      const context = await store.forkPoint(fork);
      return store.create(id, { kind: context.source.target_kind, id: context.source.target_id },
        Array.from(`Branch of ${context.source.title}`).slice(0, 120).join(""), fork, context);
    });
  }

  private async create(id: string, target: ConversationTarget, title: string, fork?: ConversationFork,
      origin?: Awaited<ReturnType<ConversationStore["forkPoint"]>>) {
    const row = await this.db.prepare(`INSERT INTO conversations
      (id,repository_id,repository_scope,target_kind,target_id,title,creator_id,source_id,source_turn_id,
       source_generation,inherited_through,fork_mode,lineage_depth) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
      .bind(id, this.repository.repositoryId, this.scope, target.kind, target.id, title, this.actorId ?? null,
        fork?.sourceId ?? null, fork?.point.id ?? null, fork?.point.generation ?? null, origin?.through ?? null, fork?.mode ?? null,
        origin ? origin.source.lineage_depth + 1 : 0).first<ConversationRow>();
    return view(row!, this.actorId);
  }

  async prepare(submission: ConversationSubmission) {
    const id = submission.conversationId;
    const conversation = await this.get(id);
    if (!conversation) {
      if (submission.after) throw new Error("conversation_not_found");
      if (!submission.fork) return { head: null, create: true, historyId: id };
      const origin = await this.forkPoint(submission.fork);
      if (origin.source.target_kind !== submission.target.kind || origin.source.target_id !== submission.target.id)
        throw new Error("conversation_target_fixed");
      if (submission.fork.mode === "regenerate" && submission.message !== origin.point.message)
        throw new Error("conversation_branch_unavailable");
      const historical = historicalSelections(submission.fork, JSON.parse(origin.point.context_json) as StoredConversationContext);
      const exactTurnIds = [...new Set([...historical.exactTurnIds, ...submission.exactTurnIds])];
      if (exactTurnIds.length > MAX_EXACT_TURNS || historical.references.length + (submission.references?.length ?? 0) > MAX_CONVERSATION_REFERENCES)
        throw new Error("conversation_selection_limit");
      const head = await this.head(origin.source.id, origin.through);
      return { head, create: true, origin, historyId: origin.source.id, historical, exactTurnIds };
    }
    const prior = await this.db.prepare("SELECT run_id,request_digest FROM conversation_turns WHERE conversation_id=? AND id=?")
      .bind(id, submission.turnId).first<{ run_id: string; request_digest: string }>();
    if (prior) {
      if (prior.request_digest !== requestDigest(submission)) throw new Error("workflow_idempotency_conflict");
      return { replay: { conversationId: id, turnId: submission.turnId, runId: prior.run_id, replay: true } satisfies ConversationLaunch };
    }
    if (submission.fork) throw new Error("workflow_idempotency_conflict");
    if (conversation.target_kind !== submission.target.kind || conversation.target_id !== submission.target.id)
      throw new Error("conversation_target_fixed");
    const head = await this.head(id);
    if (head && !isTerminalTurn(head.status)) throw new Error("conversation_turn_active");
    if (head?.id !== submission.after?.id || head?.workflow_generation !== submission.after?.generation)
      throw new Error("conversation_head_changed");
    return { head, create: false, historyId: id };
  }

  async append(submission: ConversationSubmission, run: WorkflowRun, prepared: Awaited<ReturnType<ConversationStore["prepare"]>>,
      context: ConversationContextMetadata) {
    if (prepared.create) {
      const title = (Array.from(submission.message.trim().replace(/\s+/g, " ")).slice(0, 110).join("") || "New conversation");
      await this.create(submission.conversationId, submission.target, title, submission.fork, prepared.origin);
    }
    const ordinal = (prepared.head?.ordinal ?? 0) + 1;
    const inherited = await this.db.prepare("SELECT 1 FROM conversation_timeline(?) WHERE id=?")
      .bind(submission.conversationId, submission.turnId).first();
    if (inherited) throw new Error("workflow_idempotency_conflict");
    await this.db.prepare(`INSERT INTO conversation_turns
      (conversation_id,repository_id,id,ordinal,run_id,message,request_digest,definition_digest,target_name,context_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(submission.conversationId, this.repository.repositoryId, submission.turnId,
      ordinal, run.id, submission.message, requestDigest(submission), definitionDigest(run),
      run.semanticWorkflowSnapshot!.name, JSON.stringify(context)).run();
    await this.db.prepare("UPDATE conversations SET updated_at=now() WHERE id=?").bind(submission.conversationId).run();
    if (this.actorId && submission.settings !== undefined)
      await this.preferences(submission.conversationId, { settings: submission.settings });
  }

  async history(id: string, head: TurnHead | null, exact: string[]) {
    if (!head) return { history: [], rollingCandidates: [], totalSucceeded: 0 };
    const previous = JSON.parse(head.context_json) as StoredConversationContext;
    const previousSummary = previous.version !== 1 ? previous.summary : undefined;
    const through = head.ordinal;
    const summarisedThrough = previousSummary?.throughOrdinal ?? 0;
    const select = `SELECT t.id,t.ordinal,t.message,t.run_id,
      CASE WHEN r.status='rejected' THEN 'The human rejected the result and ended this Run.'
           WHEN octet_length(r.final_output)>${MAX_CONVERSATION_INPUT_BYTES} THEN left(r.final_output,600)
           ELSE COALESCE(r.final_output,'') END AS response,
      COALESCE(octet_length(r.final_output)<=${MAX_CONVERSATION_INPUT_BYTES},true) AS complete
      FROM conversation_timeline(?) t JOIN workflow_runs r ON r.id=t.run_id
      WHERE t.ordinal<=? AND r.status IN ('succeeded','rejected')`;
    const [count, history, older] = await Promise.all([
      this.db.prepare(`SELECT count(*) AS total FROM conversation_timeline(?) t JOIN workflow_runs r ON r.id=t.run_id
        WHERE t.ordinal<=? AND t.ordinal>? AND r.status IN ('succeeded','rejected')`)
        .bind(id, through, summarisedThrough).first<{ total: number }>(),
      this.db.prepare(`SELECT * FROM (${select} ORDER BY t.ordinal DESC LIMIT ?) AS recent
        UNION ${select} AND t.id=ANY(?::uuid[])`)
        .bind(id, through, CONVERSATION_CONTEXT_LOOKBACK, id, through, exact).all<HistoryRow>(),
      this.db.prepare(`${select} AND t.ordinal>? ORDER BY t.ordinal LIMIT ?`)
        .bind(id, through, summarisedThrough, CONVERSATION_SUMMARY_BATCH_SIZE).all<HistoryRow>(),
    ]);
    const runIds = [...new Set([...history.results, ...older.results].map(item => item.run_id))];
    const [sections, interactive] = await Promise.all([
      new WorkflowResponseActions(this.db).historySections(runIds),
      new WorkflowRunContent(this.db).history(runIds),
    ]);
    const asExchange = ({ run_id, complete, ...item }: HistoryRow): HistoryExchange => {
      const responseSections = [...(sections.get(run_id) ?? []), ...(interactive.get(run_id) ?? [])]
        .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id));
      return { ...item, sections: responseSections, complete: complete && responseSections.every(section => section.complete) };
    };
    return { history: history.results.map(asExchange), rollingCandidates: older.results.map(asExchange),
      previousSummary, totalSucceeded: (previousSummary?.coveredTurns ?? 0) + (count?.total ?? 0) };
  }

  async requireHistoricalReference(reference: Extract<ConversationReference, { kind: "conversation" | "turn" | "section" }>,
    revision: string, sourceTurnId?: string) {
    if (reference.kind === "section") {
      await this.reference({ ...reference, revision });
      return;
    }
    const id = reference.kind === "conversation" ? reference.id : reference.conversationId;
    if (!await this.get(id)) throw new Error("conversation_reference_unavailable");
    const turnId = reference.kind === "turn" ? reference.turnId : sourceTurnId;
    if (turnId && !await this.db.prepare("SELECT 1 FROM conversation_timeline(?) WHERE id=?").bind(id, turnId).first())
      throw new Error("conversation_reference_unavailable");
  }

  async reference(reference: Extract<ConversationReference, { kind: "conversation" | "turn" | "section" }>): Promise<ResolvedReference> {
    const id = reference.kind === "conversation" ? reference.id : reference.conversationId;
    const conversation = await this.get(id);
    if (!conversation) throw new Error("conversation_reference_unavailable");
    const turnId = reference.kind === "conversation" ? undefined : reference.turnId;
    const turn = await this.db.prepare(`SELECT t.id,t.message,t.ordinal,t.run_id,r.workflow_generation
      FROM conversation_timeline(?) t JOIN workflow_runs r ON r.id=t.run_id
      ${turnId ? "WHERE t.id=?" : ""} ORDER BY t.ordinal DESC LIMIT 1`)
      .bind(id, ...(turnId ? [turnId] : [])).first<{ id: string; message: string; ordinal: number; run_id: string; workflow_generation: number }>();
    if (!turn && turnId) throw new Error("conversation_reference_unavailable");
    if (reference.kind === "section") {
      const { sectionId, part, itemId } = reference;
      const runId = turn!.run_id;
      let source = itemId === undefined ? await this.db.prepare(`SELECT content FROM conversation_public_run_content(?) WHERE section_id=? AND kind=?`)
        .bind(runId, sectionId, part).first<{ content: string; label?: string }>() : null;
      if (!source && (itemId !== undefined || ["question", "reviewed", "outcome"].includes(part))) {
        const item = await new WorkflowInteractions(this.db).read(runId, sectionId).catch(error => {
          if (error instanceof Error && error.message === "interaction_not_found") throw new Error("conversation_reference_unavailable");
          throw error;
        });
        const passage = workflowInteractionPassages(item).find(value => value.part === part && value.itemId === itemId);
        if (passage) source = { content: passage.text, label: passage.label };
      }
      if (!source) throw new Error("conversation_reference_unavailable");
      const revision = agentDigest([runId, sectionId, part, ...(itemId === undefined ? [] : [itemId]), source.content]);
      if (reference.revision && reference.revision !== revision || reference.quote && !source.content.includes(reference.quote))
        throw new Error("conversation_reference_unavailable");
      const text = reference.quote ?? utf8Prefix(source.content, 16_384);
      return { reference, revision, label: source.label ?? conversation.title, text, shortened: !reference.quote && text !== source.content };
    }
    const content = turn ? await this.db.prepare(`SELECT left(content,4096) AS text,
      length(content)>4096 AS shortened FROM conversation_public_run_content(?)
      WHERE kind IN ('assistant','display','question','answer','decision-title','decision-value','guidance','form-fields')
      ORDER BY CASE kind WHEN 'assistant' THEN 0 WHEN 'display' THEN 1 ELSE 2 END,section_id LIMIT 9`)
      .bind(turn.run_id).all<{ text: string; shortened: boolean }>() : undefined;
    const raw = [conversation.title, turn ? `User message\n${turn.message}` : "",
      ...(content?.results.slice(0, 8).map(item => item.text) ?? [])].filter(Boolean).join("\n\n");
    const text = utf8Prefix(raw, 16_384);
    return { reference, revision: agentDigest([turn?.run_id, turn?.workflow_generation, raw]), label: conversation.title, text,
      ...(reference.kind === "conversation" && turn ? { sourceTurnId: turn.id } : {}),
      shortened: (reference.kind === "conversation" && (turn?.ordinal ?? 0) > 1) || raw !== text ||
        Boolean(content && (content.results.length > 8 || content.results.some(item => item.shortened))) };
  }

  async referenceOptions(query: string, kind: "conversation" | "turn" | "section"): Promise<ReferenceOption[]> {
    const page = await this.list(query, undefined, undefined, undefined, kind);
    return page.items.flatMap<ReferenceOption>(item => {
      if (kind === "conversation") return [{ label: item.title, reference: { kind, id: item.id } }];
      const match = item.match;
      if (!match?.turnId) return [];
      if (kind === "turn") return [{ label: item.title, excerpt: match.excerpt, reference: { kind, conversationId: item.id, turnId: match.turnId } }];
      const part = referencePartSchema.safeParse(match.kind).data;
      return part && match.sectionId ? [{ label: item.title, excerpt: match.excerpt,
        reference: { kind, conversationId: item.id, turnId: match.turnId, sectionId: match.sectionId, part } }] : [];
    }).slice(0, 20);
  }

  async list(query: string, target?: ConversationTarget, before?: ConversationCursor, filters?: ConversationFilters,
      matchKind?: "conversation" | "turn" | "section"): Promise<ConversationList> {
    const conditions = ["c.repository_id=?", "c.repository_scope=?", "c.deleted_at IS NULL"];
    const parameters: unknown[] = [this.repository.repositoryId, this.scope];
    if (target) {
      conditions.push("c.target_kind=? AND c.target_id=?");
      parameters.push(target.kind, target.id);
    }
    const pinned = "COALESCE(p.pinned,false)";
    conditions.push(filters?.state === "archived" ? "p.archived" : "NOT COALESCE(p.archived,false)");
    if (filters?.state === "pinned") conditions.push("p.pinned");
    if (filters?.category) { conditions.push("lower(p.category)=lower(?)"); parameters.push(filters.category); }
    const status = "COALESCE(local.status,inherited_head.status)";
    if (filters?.status === "active") conditions.push(`${status} IN ('queued','running','waiting_approval','cancelling')`);
    if (filters?.status === "waiting") conditions.push(`${status}='waiting_approval'`);
    if (filters?.status === "finished") conditions.push(`${status} IN ('succeeded','failed','cancelled','rejected')`);
    if (before) {
      conditions.push(`(${pinned},c.updated_at,c.id)<(?,?::timestamptz,?::uuid)`);
      parameters.push(before.pinned ?? false, before.updatedAt, before.id);
    }
    const useSearch = Boolean(query || matchKind === "turn" || matchKind === "section");
    const search = useSearch ? `WITH RECURSIVE term AS (SELECT websearch_to_tsquery('simple',?::text) AS query,?::text AS raw),
      candidates AS (
        ${query ? `SELECT s.* FROM conversation_search s CROSS JOIN term WHERE s.document @@ term.query
          UNION ALL SELECT s.* FROM conversation_search s CROSS JOIN term
          WHERE s.kind IN ('title','message') AND strpos(lower(s.content),lower(term.raw))>0 AND NOT s.document @@ term.query`
          : "SELECT * FROM conversation_search"}
      ),
      hits AS (
        SELECT s.conversation_id,s.turn_id,s.section_id,s.kind,t.ordinal,s.content,
          ts_rank(s.document,term.query) AS rank
        FROM candidates s JOIN conversations origin ON origin.id=s.conversation_id
        LEFT JOIN conversation_turns t ON t.conversation_id=s.conversation_id AND t.id=s.turn_id CROSS JOIN term
        WHERE origin.repository_id=? AND origin.repository_scope=?
          ${matchKind === "turn" ? "AND s.kind='message'" : matchKind === "section" ?
            "AND s.section_id<>'' AND s.kind NOT IN ('draft','draft-title')" : ""}
      ), inherited AS (
        SELECT * FROM hits UNION ALL
        SELECT c.id,i.turn_id,i.section_id,i.kind,i.ordinal,i.content,i.rank
        FROM inherited i JOIN conversations c ON c.source_id=i.conversation_id AND c.inherited_through>=i.ordinal
      ), best AS (
        SELECT DISTINCT ON (conversation_id) conversation_id,turn_id,section_id,kind,content
        FROM inherited ORDER BY conversation_id,rank DESC,ordinal DESC NULLS LAST,kind,section_id
      )` : "";
    const match = useSearch ? `,b.turn_id,b.section_id,b.kind,
      left(ts_headline('simple',left(b.content,65536),term.query,'StartSel=⟦, StopSel=⟧, MaxFragments=1, MaxWords=24'),400) AS excerpt` : "";
    const { results } = await this.db.prepare(`${search} SELECT c.*,p.archived,p.category,${pinned} AS pinned,${status} AS status,
      to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_date ${match}
      FROM conversations c ${useSearch ? "JOIN best b ON b.conversation_id=c.id CROSS JOIN term" : ""}
      LEFT JOIN conversation_preferences p ON p.conversation_id=c.id AND p.user_id=?
      LEFT JOIN LATERAL (SELECT r.status FROM conversation_turns t JOIN workflow_runs r ON r.id=t.run_id
        WHERE t.conversation_id=c.id ORDER BY t.ordinal DESC LIMIT 1) local ON true
      LEFT JOIN LATERAL (SELECT r.status FROM conversation_timeline(c.id) t JOIN workflow_runs r ON r.id=t.run_id
        WHERE local.status IS NULL AND c.inherited_through>0 ORDER BY t.ordinal DESC LIMIT 1) inherited_head ON true
      WHERE ${conditions.join(" AND ")} ORDER BY pinned DESC,c.updated_at DESC,c.id DESC LIMIT ?`)
      .bind(...(useSearch ? [query, query, this.repository.repositoryId, this.scope] : []), this.actorId ?? null, ...parameters, LIST_LIMIT + 1)
      .all<ConversationRow & { cursor_date: string; turn_id: string | null; section_id: string | null; kind: string; excerpt: string }>();
    const items = results.slice(0, LIST_LIMIT);
    const last = items.at(-1);
    return { items: items.map(row => ({ ...view(row, this.actorId), ...(useSearch ? { match: {
      turnId: row.turn_id ?? undefined, sectionId: row.section_id || undefined, kind: row.kind, excerpt: row.excerpt,
    } } : {}) })), next: last && results.length > LIST_LIMIT ? { id: last.id, updatedAt: last.cursor_date, pinned: last.pinned } : null };
  }

  async rename(id: string, title: string) {
    const row = await this.db.prepare(`UPDATE conversations SET title=?,updated_at=now()
      WHERE id=? AND repository_id=? AND repository_scope=? AND deleted_at IS NULL RETURNING *`)
      .bind(title, id, this.repository.repositoryId, this.scope).first<ConversationRow>();
    if (!row) throw new Error("conversation_not_found");
    return view({ ...row, ...await this.get(id) }, this.actorId);
  }

  async preferences(id: string, preferences: Partial<ConversationPreferences>) {
    return this.db.transaction(async db => {
      const store = new ConversationStore(db, this.repository, this.actorId);
      const row = await store.get(id);
      if (!row) throw new Error("conversation_not_found");
      if (!this.actorId) throw new Error("permission_denied");
      const next = { ...view(row, this.actorId).preferences!, ...preferences };
      await db.prepare(`INSERT INTO conversation_preferences (conversation_id,repository_id,user_id,pinned,archived,category,execution_settings)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT (conversation_id,user_id) DO UPDATE
        SET pinned=EXCLUDED.pinned,archived=EXCLUDED.archived,category=EXCLUDED.category,execution_settings=EXCLUDED.execution_settings`)
        .bind(id, this.repository.repositoryId, this.actorId, next.pinned, next.archived, next.category, next.settings ? JSON.stringify(next.settings) : null).run();
      return { ...view(row, this.actorId), preferences: next };
    });
  }

  async delete(id: string) {
    return this.db.transaction(async db => {
      const row = await db.prepare(`SELECT creator_id,deleted_at FROM conversations
        WHERE id=? AND repository_id=? AND repository_scope=?`).bind(id, this.repository.repositoryId, this.scope)
        .first<{ creator_id: number | null; deleted_at: string | null }>();
      if (!row) throw new Error("conversation_not_found");
      if (!this.actorId || row.creator_id !== this.actorId) throw new Error("permission_denied");
      if (row.deleted_at) return { deleted: true };
      const head = await new ConversationStore(db, this.repository, this.actorId).head(id);
      if (head && !isTerminalTurn(head.status)) throw new Error("conversation_turn_active");
      await db.prepare("UPDATE conversations SET deleted_at=clock_timestamp() WHERE id=?").bind(id).run();
      return { deleted: true };
    });
  }

  async detail(id: string, before?: number, focus?: string, section?: string): Promise<ConversationDetail | null> {
    const conversation = await this.get(id);
    if (!conversation) return null;
    const head = await this.head(id);
    const anchored = focus ? await this.db.prepare("SELECT ordinal FROM conversation_timeline(?) WHERE id=?")
      .bind(id, focus).first<{ ordinal: number }>() : undefined;
    const pageThrough = Math.min(head?.ordinal ?? 0, before !== undefined ? before - 1 :
      anchored ? anchored.ordinal + 2 : head?.ordinal ?? 0);
    const actions = new WorkflowResponseActions(this.db);
    const contentStore = new WorkflowRunContent(this.db);
    const storage = new D1WorkflowRunStorage(this.db, undefined, this.repository.repositoryId);
    const [page, alternatives, sourceAvailable] = await Promise.all([
      this.db.prepare(`WITH timeline AS (SELECT * FROM conversation_timeline(?))
        SELECT t.id,t.message,t.ordinal,t.conversation_id,t.run_id,t.target_name,t.definition_digest,t.context_json,
        r.status,r.workflow_generation,r.created_at,r.failure_message,r.final_output,r.final_external_url,r.execution_overrides,
        CASE WHEN r.status='failed' THEN (
          SELECT c.failure_json FROM agent_continuations c
          JOIN workflow_step_attempts a ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration
            AND a.attempt=c.attempt AND c.activation_id=COALESCE(a.graph_activation_id,a.step_id)
          WHERE c.run_id=r.id AND c.generation=r.workflow_generation AND c.failure_json IS NOT NULL
            AND a.status='failed' AND a.failure_category=r.failure_code AND a.safe_failure_message=r.failure_message
          ORDER BY a.completed_at,a.ordinal LIMIT 1
        ) END AS agent_failure_json,
        CASE WHEN r.status='failed' THEN (
          SELECT a.failure_diagnostics_json FROM workflow_step_attempts a
          WHERE a.run_id=r.id AND a.status='failed' AND a.failure_category=r.failure_code AND a.safe_failure_message=r.failure_message
            AND a.failure_diagnostics_json IS NOT NULL AND a.completed_at>=COALESCE(r.started_at,r.created_at)
          ORDER BY a.completed_at DESC,a.ordinal LIMIT 1
        ) END AS failure_diagnostics_json,
        EXISTS (SELECT 1 FROM json_array_elements(r.execution_plan_json->'nodes') node
          WHERE node->>'blockType' IN ('human-decision','human-input','human-edit','display-output','approval')
            OR node->>'blockType'='agent' AND node->'config'->>'responseVisibility'='visible') AS interactive,
        EXISTS (SELECT 1 FROM json_each(r.agent_snapshots_json) a
          WHERE a.value->'team' IS NOT NULL OR a.value->>'planning'='true') AS agent_orchestration,
        CASE WHEN t.conversation_id=? AND t.ordinal=? THEN COALESCE(original.definition_digest,p.definition_digest)
          ELSE p.definition_digest END AS previous_definition_digest
        FROM timeline t JOIN workflow_runs r ON r.id=t.run_id LEFT JOIN timeline p ON p.ordinal=t.ordinal-1
        LEFT JOIN LATERAL (SELECT definition_digest FROM conversation_timeline(?) WHERE id=?) original ON true
        WHERE t.ordinal<=? ORDER BY t.ordinal DESC LIMIT ?`)
        .bind(id, id, (conversation.inherited_through ?? -1) + 1, conversation.source_id, conversation.source_turn_id, pageThrough, TURNS_PER_PAGE + 1)
        .all<TurnRow>(),
      this.db.prepare(`SELECT id,title,source_turn_id AS "sourceTurnId",fork_mode AS mode FROM conversations
        WHERE source_id=? AND repository_id=? AND repository_scope=? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 40`)
        .bind(id, this.repository.repositoryId, this.scope).all<NonNullable<ConversationDetail["alternatives"]>[number]>(),
      conversation.source_id ? this.get(conversation.source_id) : undefined,
    ]);
    // When this page includes the head, its query has the same status as the returned turn.
    const currentHead = head && (page.results.find(row => row.id === head.id) ?? head);
    const localHead = currentHead?.conversation_id === id && before === undefined ? currentHead : undefined;
    const [failed, approval, pendingToolReview] = await Promise.all([
      localHead?.status === "failed" ? storage.getRun(localHead.run_id) : undefined,
      localHead?.status === "waiting_approval" ? new D1WorkflowApprovalStore(this.db).active(localHead.run_id) : undefined,
      localHead && ["running","waiting_approval"].includes(localHead.status) ? this.db.prepare(`SELECT 1 FROM agent_tool_approvals a
        JOIN agent_tool_invocations i ON i.id=a.invocation_id JOIN agent_continuations c ON c.id=i.continuation_id
        WHERE c.run_id=? AND c.generation=? AND c.state='waiting' AND i.state='waiting' AND a.status='pending' AND a.expires_at>? LIMIT 1`)
        .bind(localHead.run_id,localHead.workflow_generation,Date.now()).first() : undefined,
    ]);
    const selected = page.results.slice(0, TURNS_PER_PAGE).reverse();
    const turns = await Promise.all(selected.map(async row => {
      const context = JSON.parse(row.context_json) as StoredConversationContext;
      const summaryUsed = context.version === 1 ? Boolean(context.summary) : context.summaryIncluded;
      const [sections, content, deliverables, collectionFailure] = await Promise.all([
        row.status === "succeeded" ? actions.sections(row.run_id, row.final_output) : [],
        row.interactive ? contentStore.page(row.run_id, undefined, row.id === focus && before === undefined ? section : undefined) : undefined,
        runFileDeliverables(this.db,row.run_id),
        this.db.prepare("SELECT 1 FROM workflow_step_attempts WHERE run_id=? AND provider_state IN ('codex_collection_failed','codex_collection_recoverable','codex_collection_lost') LIMIT 1")
          .bind(row.run_id).first(),
      ]);
      const hasDisplayedTerminal = content?.items.some(item => item.kind === "display" && item.section.terminal);
      return { id: row.id, ordinal: row.ordinal, ...(deliverables.length?{deliverables}:{}),
        ...(collectionFailure?{collectionFailed:true as const}:{}),...(row.agent_orchestration?{agentOrchestration:true as const}:{}), message: row.message, runId: row.run_id, status: row.status,
        generation: row.workflow_generation, createdAt: row.created_at, targetName: row.target_name, inherited: row.conversation_id !== id,
        definitionChanged: Boolean(row.previous_definition_digest && row.previous_definition_digest !== row.definition_digest),
        summaryUsed, summaryLimited: context.version !== 1 && summaryUsed && context.summary?.detailsOmitted,
        omittedHistory: context.omittedHistory,
        ...(context.version !== 1 ? { references: context.references?.map(({ reference, revision, label, included, shortened }) =>
          ({ reference, revision, label, included, shortened })), omittedReferences: context.omittedReferences } : {}),
        ...(context.version === CONVERSATION_CONTEXT_VERSION ? { requestedExactTurnIds: context.requestedExactTurnIds,
          historicalContextIncomplete: context.historicalContextIncomplete, ...(context.files?.length ? { files: context.files } : {}) } : {}),
        settings: row.execution_overrides ? executionOverridesSchema.parse(JSON.parse(row.execution_overrides)) : undefined,
        failureMessage: row.failure_message ?? undefined, agentFailure: agentFailureEvidence(parseJournaledAgentFailure(row.agent_failure_json)),
        failureDiagnostic: parseStoredOperationDiagnostics(row.failure_diagnostics_json,workflowOperationDiagnosticSchema),
        externalUrl: row.final_external_url ?? undefined,
        sections: hasDisplayedTerminal ? sections.filter(section => section.id !== row.run_id + ":output") : sections,
        ...(content ? { content } : {}),
      };
    }));
    return { conversation: view({ ...conversation, status: currentHead?.status }, this.actorId), turns, earlier: page.results.length > TURNS_PER_PAGE ? selected[0].ordinal : null,
      head: currentHead ? { id: currentHead.id, generation: currentHead.workflow_generation } : null, retryEligible: manualRetryEligibility(failed).eligible,
      ...(conversation.source_id ? { lineage: { sourceId: conversation.source_id, mode: conversation.fork_mode!,
        point: { id: conversation.source_turn_id!, generation: conversation.source_generation! }, sourceAvailable: Boolean(sourceAvailable) } } : {}),
      alternatives: alternatives.results,
      approval: approval?.status === "pending" ? { requestId: approval.requestId, message: approval.message, reviewText: approval.reviewText } : undefined,
      awaitingToolReview: Boolean(pendingToolReview) || currentHead?.status === "waiting_approval" && !approval && !turns.find(turn => turn.id === currentHead.id)?.content?.active,
    };
  }

  async link(runId: string, includeDeleted = false): Promise<RunDetail["conversation"]> {
    const row = await this.db.prepare(`SELECT t.conversation_id,t.id,t.message,
      c.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM conversation_turns next WHERE next.conversation_id=t.conversation_id AND next.ordinal>t.ordinal) AS latest
      FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
      WHERE t.run_id=? AND c.repository_id=? AND c.repository_scope=? AND (? OR c.deleted_at IS NULL)`)
      .bind(runId, this.repository.repositoryId, this.scope, includeDeleted).first<{ conversation_id: string; id: string; message: string; latest: boolean }>();
    return row ? { id: row.conversation_id, turnId: row.id, message: row.message, isLatest: row.latest } : undefined;
  }
}
