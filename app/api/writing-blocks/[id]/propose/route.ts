import { writingIdSchema, writingProposalSchema, writingRunKey } from "../../../../../adt-runtime/src/writing-contract";
import type { ConversationTarget } from "../../../../../adt-runtime/src/conversation-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { resolveWorkflowRunSnapshot, workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { getWorkflowRunStorage, workflowRuntimeCommand } from "@/lib/workflow-services";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const id = writingIdSchema.parse((await context.params).id);
    const proposal = writingProposalSchema.parse(await readBoundedJson(request, 150_000));
    const scope = workflowRepositoryContext(auth.access);
    const prepared = await workflowRuntimeCommand<{ replay: string } | { initialInput: string; target: ConversationTarget }>({
      operation: "writing.prepare", repositoryId: scope.repositoryId, scope, actorId: auth.access.githubId, id, proposal,
    });
    if ("replay" in prepared) return Response.json({ runId: prepared.replay }, { headers: noStoreHeaders });
    const run = await resolveWorkflowRunSnapshot(auth.access, prepared.target, prepared.initialInput, writingRunKey(id, proposal.requestId));
    const result = await (await getWorkflowRunStorage(scope.repositoryId)).createWritingRun(run, { id, proposal }, auth.access.githubId);
    return Response.json(result, { status: 201, headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
