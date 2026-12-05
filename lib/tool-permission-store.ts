import { z } from "zod";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { githubLoginSchema, githubUserIdSchema, type ToolPermission, type ToolPermissionEdit } from "../adt-runtime/src/tool-permissions-contract.ts";

type Environment = Record<string, string | undefined>;
const legacyRoles = {
  ADT_TOOL_APPROVERS: ["approver"],
  ADT_TOOL_OPERATORS: ["operator"],
  ADT_TOOL_POLICY_ADMINS: ["policy_admin", "knowledge_maintainer"],
} as const;
const identitySchema = z.object({ id: githubUserIdSchema, login: githubLoginSchema });

export class ToolPermissionStore {
  private readonly db: PostgresWorkflowDatabase;
  private readonly env: Environment;
  private readonly repositoryId: number;
  private readonly fetcher: typeof fetch;
  constructor(db: PostgresWorkflowDatabase, env: Environment, repositoryId: number, fetcher: typeof fetch = fetch) {
    this.db = db;
    this.env = env;
    this.repositoryId = repositoryId;
    this.fetcher = fetcher;
  }

  private recoveryAdmins() {
    const entries = this.env.ADT_PERMISSION_RECOVERY_ADMINISTRATORS?.trim();
    if (!entries) return [];
    return entries.split(",").map(value => {
      const match = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(value.trim());
      if (!match) throw new Error("permission_recovery_configuration_invalid");
      const repositoryId = githubUserIdSchema.safeParse(Number(match[1]));
      const githubId = githubUserIdSchema.safeParse(Number(match[2]));
      if (!repositoryId.success || !githubId.success) throw new Error("permission_recovery_configuration_invalid");
      return { repositoryId: repositoryId.data, githubId: githubId.data };
    }).filter(entry => entry.repositoryId === this.repositoryId).map(entry => entry.githubId);
  }

  private async resolve(login: string) {
    const url = `https://api.github.com/users/${encodeURIComponent(githubLoginSchema.parse(login))}`;
    const response = await this.fetcher(url, { headers: { accept: "application/vnd.github+json",
      "user-agent": "artifact-dev-toolkit" }, redirect: "error", signal: AbortSignal.timeout(4_000) })
      .catch(() => { throw new Error("permission_identity_unavailable"); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(response.status === 404 ? "permission_identity_unknown" : "permission_identity_unavailable");
    }
    const identity = identitySchema.safeParse(await response.json().catch(() => undefined)).data;
    if (!identity) throw new Error("permission_identity_unavailable");
    if (identity.login.toLowerCase() !== login.toLowerCase()) throw new Error("permission_identity_unknown");
    return identity;
  }

  async initialize() {
    const repo = this.repositoryId;
    const initialized = () => this.db.prepare("SELECT 1 FROM tool_permission_initializations WHERE repository_id=?").bind(repo).first();
    if (await initialized()) return;
    const assignments = new Map<string, Set<ToolPermission>>();
    for (const [key, roles] of Object.entries(legacyRoles)) {
      for (const value of (this.env[key] ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean)) {
        if (!githubLoginSchema.safeParse(value).success) throw new Error("permission_migration_invalid");
        const grants = assignments.get(value) ?? new Set<ToolPermission>();
        roles.forEach(role => grants.add(role));
        assignments.set(value, grants);
      }
    }
    if (assignments.size && !this.recoveryAdmins().length) throw new Error("permission_migration_scope_required");
    const entries = [...assignments];
    const identities: { id: number; login: string }[] = [];
    try {
      for (let start = 0; start < entries.length; start += 10) {
        identities.push(...await Promise.all(entries.slice(start, start + 10).map(([login]) => this.resolve(login))));
      }
    } catch (error) {
      if (await initialized()) return;
      throw new Error(error instanceof Error && error.message === "permission_identity_unknown"
        ? "permission_migration_identity_unknown" : "permission_migration_unavailable");
    }
    await this.db.transaction(async tx => {
      const created = await tx.prepare(`INSERT INTO tool_permission_initializations (repository_id)
        VALUES (?) ON CONFLICT DO NOTHING RETURNING repository_id`).bind(repo).first();
      if (!created) return;
      for (const [index, [login, roles]] of entries.entries()) {
        const identity = identities[index];
        await tx.prepare("INSERT INTO tool_permission_legacy_identities (repository_id,login,github_id) VALUES (?,?,?)")
          .bind(repo, login, identity.id).run();
        for (const role of roles) await this.write(tx, identity.id, identity.login, role, true, null);
      }
    });
  }

  async has(githubId: number | undefined, role: ToolPermission, tx?: PostgresWorkflowDatabase) {
    if (!githubId) return false;
    if (role === "permission_admin" && this.recoveryAdmins().includes(githubId)) return true;
    if (!tx) await this.initialize();
    return this.hasGrant(githubId, role, tx ?? this.db);
  }

  private async hasGrant(githubId: number, role: ToolPermission, database = this.db) {
    return Boolean(await database.prepare(`SELECT 1 FROM tool_permission_grants
      WHERE repository_id=? AND github_id=? AND role=?`).bind(this.repositoryId, githubId, role).first());
  }

  async hasApproved(approval: { decided_by_id?: number | null; decided_by: string | null }, tx?: PostgresWorkflowDatabase) {
    if (!tx) await this.initialize();
    const database = tx ?? this.db;
    const id = approval.decided_by_id ?? await database.prepare(`SELECT github_id FROM tool_permission_legacy_identities
      WHERE repository_id=? AND login=?`).bind(this.repositoryId, approval.decided_by?.toLowerCase() ?? "").first<number>("github_id");
    return this.has(id ?? undefined, "approver", database);
  }

  transaction<T>(work: (database: PostgresWorkflowDatabase) => Promise<T>) {
    return this.db.transaction(work);
  }

  async inspect(actorId: number) {
    const recovery = this.recoveryAdmins().includes(actorId);
    await this.initialize();
    return this.permissionView(actorId, recovery);
  }

  private async permissionView(actorId: number, recovery: boolean) {
    const canManage = recovery || await this.hasGrant(actorId, "permission_admin");
    if (!canManage) return { canManage, recovery, grants: [], audit: [] };
    const { results: grants } = await this.db.prepare(`SELECT github_id AS "githubId",login,role FROM tool_permission_grants
      WHERE repository_id=? ORDER BY login,github_id,role`).bind(this.repositoryId)
      .all<{ githubId: number; login: string; role: ToolPermission }>();
    const { results: audit } = await this.db.prepare(`SELECT id,actor_id AS "actorId",subject_id AS "subjectId",login,role,granted,
      created_at AS "createdAt" FROM tool_permission_audit WHERE repository_id=? ORDER BY id DESC LIMIT 30`)
      .bind(this.repositoryId).all<{ id: number; actorId: number | null; subjectId: number; login: string;
        role: ToolPermission; granted: boolean; createdAt: string }>();
    return { canManage, recovery, grants, audit };
  }

  private async write(tx: PostgresWorkflowDatabase, id: number, login: string, role: ToolPermission, granted: boolean, actorId: number | null) {
    const result = granted
      ? await tx.prepare(`INSERT INTO tool_permission_grants (repository_id,github_id,login,role)
          VALUES (?,?,?,?) ON CONFLICT DO NOTHING`).bind(this.repositoryId, id, login, role).run()
      : await tx.prepare(`DELETE FROM tool_permission_grants WHERE repository_id=? AND github_id=? AND role=?`)
          .bind(this.repositoryId, id, role).run();
    if (result.meta.changes) await tx.prepare(`INSERT INTO tool_permission_audit
      (repository_id,actor_id,subject_id,login,role,granted) VALUES (?,?,?,?,?,?)`)
      .bind(this.repositoryId, actorId, id, login, role, granted).run();
  }

  async edit(actorId: number, input: ToolPermissionEdit) {
    const recovery = this.recoveryAdmins().includes(actorId);
    if (!recovery && input.role === "permission_admin") throw new Error("permission_denied");
    await this.initialize();
    if (!recovery && !await this.hasGrant(actorId, "permission_admin")) throw new Error("permission_denied");
    let id: number, login: string;
    if ("login" in input.subject) {
      const identity = await this.resolve(input.subject.login);
      id = identity.id;
      login = identity.login;
    } else {
      if (input.granted) throw new Error("permission_identity_unknown");
      id = input.subject.githubId;
      login = await this.db.prepare(`SELECT login FROM tool_permission_grants
        WHERE repository_id=? AND github_id=? AND role=?`).bind(this.repositoryId, id, input.role).first<string>("login") ?? String(id);
    }
    await this.db.transaction(async tx => {
      if ((id === actorId && (!recovery || input.role === "permission_admin")) ||
        (!recovery && (!await this.hasGrant(actorId, "permission_admin", tx) || await this.has(id, "permission_admin", tx)))) {
        throw new Error("permission_denied");
      }
      await this.write(tx, id, login, input.role, input.granted, actorId);
    });
    return this.permissionView(actorId, recovery);
  }
}
