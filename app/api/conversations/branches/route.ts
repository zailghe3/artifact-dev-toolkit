import { z } from "zod";
import { conversationForkSchema, conversationIdSchema } from "../../../../adt-runtime/src/conversation-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

const bodySchema = z.object({ id: conversationIdSchema, fork: conversationForkSchema.extend({ mode: z.literal("branch") }) }).strict();

export async function POST(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const { id, fork } = bodySchema.parse(await readBoundedJson(request, 2048));
    const scope = workflowRepositoryContext(auth.access);
    const branch = await workflowRuntimeCommand({ operation: "conversations.branch", repositoryId: scope.repositoryId,
      scope, id, fork, actorId: auth.access.githubId });
    return Response.json(branch, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
