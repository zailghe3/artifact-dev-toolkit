import { toolPermissionEditSchema } from "@/adt-runtime/src/tool-permissions-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

async function operate(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const change = request.method === "PUT" ? toolPermissionEditSchema.parse(await readBoundedJson(request, 2048)) : undefined;
    const result = await workflowRuntimeCommand({ operation: "permissions", repositoryId: auth.access.repositoryId,
      actorId: auth.session.githubId, change });
    return Response.json(result, { headers: noStoreHeaders });
  } catch (error) {
    return workflowError(error);
  }
}

export const GET = operate;
export const PUT = operate;
