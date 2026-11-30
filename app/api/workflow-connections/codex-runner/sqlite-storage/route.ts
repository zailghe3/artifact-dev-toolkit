import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { withApiMutationOutcome } from "@/lib/api-request";
import { runnerOperationalFailure } from "@/lib/codex-runner-actions";
import { CodexRunnerError, type RunnerOperationError } from "@/lib/codex-runner-client";
import { runnerSqliteActionSchema } from "@/lib/codex-runner-operational-contract";
import { getRuntimeCodexRunnerClient } from "@/lib/workflow-services";

const statuses: Partial<Record<RunnerOperationError, number>> = {
  device_auth_start_failed: 503,
  codex_logout_failed: 503,
  codex_auth_unavailable: 503,
  runner_busy: 409,
  backup_not_found: 404,
  invalid_backup: 409,
  sqlite_backup_failed: 503,
  sqlite_backup_insufficient_space: 503,
  app_server_shutdown_unconfirmed: 503,
  restore_failed_rolled_back: 503,
  restore_rollback_failed: 503,
  storage_operation_result_unknown: 503,
  sqlite_home_not_configured: 409,
};

function failure(error: unknown, action?: "backup" | "restore") {
  if (error instanceof CodexRunnerError && error.runnerCode && Object.hasOwn(statuses, error.runnerCode)) {
    const { runnerCode, transport, details } = error;
    const response = Response.json({
      error: runnerCode, code: runnerCode, requestId: details.incidentId, runnerEvidence: details, runnerTransport: transport,
    }, { status: statuses[runnerCode], headers: noStoreHeaders });
    if (action === "restore" && (runnerCode === "restore_failed_rolled_back" || runnerCode === "restore_rollback_failed")) {
      return withApiMutationOutcome(response, "definitive_failure");
    }
    return response;
  }
  return runnerOperationalFailure(error, "The Runner could not access SQLite storage.");
}

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const client = await getRuntimeCodexRunnerClient(auth.access.repositoryId);
    return Response.json(await client.sqliteStorage(), { headers: noStoreHeaders });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  const input = runnerSqliteActionSchema.safeParse(await readBoundedJson(request, 512).catch(() => undefined));
  if (!input.success) {
    return withApiMutationOutcome(Response.json({ error: "invalid_request" }, { status: 400, headers: noStoreHeaders }), "rejected");
  }

  const { data } = input;
  try {
    const client = await getRuntimeCodexRunnerClient(auth.access.repositoryId);
    if (data.action === "backup") {
      return Response.json(await client.createSqliteBackup(), { status: 201, headers: noStoreHeaders });
    }
    return Response.json(await client.restoreSqliteBackup(data.backupId), { headers: noStoreHeaders });
  } catch (error) {
    return failure(error, data.action);
  }
}
