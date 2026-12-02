import { fileSelection, MAX_FILE_BYTES } from "../../../../../adt-runtime/src/file-contract.ts";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { fileError, gatewayFileTransfer } from "@/lib/file-gateway";
import { adtRuntimeConfiguration, getWorkflowEnvironment } from "@/lib/worker-runtime-service";

type Context = { params: Promise<{ id: string; versionId: string }> };
async function transfer(request: Request, context: Context, kind: "upload" | "download" | "preview") {
  const auth = await requireApiRepositoryAccess(request, kind === "upload" ? { fresh: true, mutationFormat: "binary" } : {});
  if (auth instanceof Response) return auth;
  const selection = fileSelection.safeParse(await context.params);
  if (!selection.success) return fileError("invalid_request");
  if (kind === "upload" && Number(request.headers.get("content-length")) > MAX_FILE_BYTES) return fileError("file_size_limit");
  const env = await getWorkflowEnvironment();
  return gatewayFileTransfer(adtRuntimeConfiguration(env as unknown as Record<string, unknown>),
    { repositoryId: auth.access.repositoryId, actorId: auth.access.githubId }, selection.data, kind, request);
}

export function PUT(request: Request, context: Context) { return transfer(request, context, "upload"); }
export function GET(request: Request, context: Context) {
  return transfer(request, context, new URL(request.url).searchParams.get("preview") === "1" ? "preview" : "download");
}
