import { writingChangeSchema, writingIdSchema, writingRevisionSchema, type WritingBlock } from "../../../../adt-runtime/src/writing-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const id = writingIdSchema.parse((await context.params).id);
    const params = new URL(request.url).searchParams;
    const revision = params.has("revision") ? writingRevisionSchema.parse(Number(params.get("revision"))) : undefined;
    const before = params.has("before") ? writingRevisionSchema.parse(Number(params.get("before"))) : undefined;
    const scope = workflowRepositoryContext(auth.access);
    const block = await workflowRuntimeCommand<WritingBlock>({ operation: "writing.detail", repositoryId: scope.repositoryId, scope,
      id, actorId: auth.access.githubId, revision, before });
    return Response.json({ ...block, editorScope: `${scope.repositoryId}:${auth.access.githubId}` }, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function PATCH(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const id = writingIdSchema.parse((await context.params).id);
    const change = writingChangeSchema.parse(await readBoundedJson(request, 1_600_000));
    const scope = workflowRepositoryContext(auth.access);
    const revision = await workflowRuntimeCommand({ operation: "writing.change", repositoryId: scope.repositoryId, scope,
      id, actorId: auth.access.githubId, change });
    return Response.json(revision, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
