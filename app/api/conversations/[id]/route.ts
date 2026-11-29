import { z } from "zod";
import { conversationIdSchema, conversationPreferencesSchema, conversationTitleSchema } from "../../../../adt-runtime/src/conversation-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import type { ConversationDetail, ConversationSummary } from "@/lib/conversation-types";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const id = conversationIdSchema.parse((await context.params).id);
    const search = new URL(request.url).searchParams;
    const raw = search.get("before");
    const before = raw === null ? undefined : z.coerce.number().int().positive().max(2_147_483_647).parse(raw);
    const scope = workflowRepositoryContext(auth.access);
    const data = await workflowRuntimeCommand<ConversationDetail | null>({ operation: "conversations.detail", repositoryId: scope.repositoryId,
      scope, id, before, focus: conversationIdSchema.optional().parse(search.get("focus") ?? undefined),
      section: z.string().max(256).optional().parse(search.get("section") ?? undefined), actorId: auth.access.githubId });
    if (!data) throw new Error("conversation_not_found");
    return Response.json(data, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function PATCH(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const id = conversationIdSchema.parse((await context.params).id);
    const update = z.union([z.object({ title: conversationTitleSchema }).strict(),
      z.object({ preferences: conversationPreferencesSchema.partial() }).strict()]).parse(await readBoundedJson(request, 2048));
    const scope = workflowRepositoryContext(auth.access);
    const operationContext = { repositoryId: scope.repositoryId, scope, id, actorId: auth.access.githubId };
    const result = await workflowRuntimeCommand<ConversationSummary>("title" in update
      ? { operation: "conversations.rename", ...operationContext, title: update.title }
      : { operation: "conversations.organise", ...operationContext, preferences: update.preferences });
    return Response.json(result, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function DELETE(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const id = conversationIdSchema.parse((await context.params).id);
    z.object({ confirmed: z.literal(true) }).strict().parse(await readBoundedJson(request, 256));
    const scope = workflowRepositoryContext(auth.access);
    const result = await workflowRuntimeCommand({ operation: "conversations.delete", repositoryId: scope.repositoryId,
      scope, id, actorId: auth.access.githubId });
    return Response.json(result, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
