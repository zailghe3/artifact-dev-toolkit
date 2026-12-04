import { fileCommands, type FileCommand } from "../../../adt-runtime/src/file-contract.ts";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { readBoundedJson } from "@/lib/bounded-json";
import { fileError, gatewayFileCommand } from "@/lib/file-gateway";
import { hasRepositoryPermission } from "@/lib/workflow-services";
import { adtRuntimeConfiguration, getWorkflowEnvironment } from "@/lib/worker-runtime-service";

async function dispatch(request: Request, command: FileCommand) {
  const passive = ["list", "get", "excerpt", "readiness"].includes(command.action);
  const auth = await requireApiRepositoryAccess(request, { fresh: !passive });
  if (auth instanceof Response) return auth;
  const env = await getWorkflowEnvironment();
  if ((command.action === "validate" || command.action === "reconcile") &&
    !await hasRepositoryPermission(auth.access.repositoryId, auth.access.githubId, "operator").catch(() => false))
    return fileError("forbidden");
  return gatewayFileCommand(adtRuntimeConfiguration(env as unknown as Record<string, unknown>),
    { repositoryId: auth.access.repositoryId, actorId: auth.access.githubId }, command);
}
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const action = params.get("action") ?? "list";
  const input = action === "get" ? { action, id: params.get("id"), beforeVersion: params.has("beforeVersion") ? Number(params.get("beforeVersion")) : undefined } : action === "readiness" ? { action } :
    action === "excerpt" ? { action, selection: { id: params.get("id"), versionId: params.get("versionId") } } :
    { action, query: params.get("q") ?? "", state: params.get("state") ?? "active", sort: params.get("sort") ?? "modified",
      offset: Number(params.get("offset") ?? 0), media: params.get("media") ?? "all" };
  const parsed = fileCommands.safeParse(input);
  if (!parsed.success || !["list", "get", "excerpt", "readiness"].includes(parsed.data.action)) return fileError("invalid_request");
  return dispatch(request, parsed.data);
}
export async function POST(request: Request) {
  try {
    const parsed = fileCommands.safeParse(await readBoundedJson(request, 16_000));
    if (!parsed.success || ["list", "get", "excerpt", "readiness"].includes(parsed.data.action)) return fileError("invalid_request");
    return await dispatch(request, parsed.data);
  } catch { return fileError("invalid_request"); }
}
