import { z } from "zod";
import { conversationCursorSchema, conversationFiltersSchema,
  conversationSubmissionSchema, conversationTargetSchema } from "../../../adt-runtime/src/conversation-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import type { ConversationList } from "@/lib/conversation-types";
import { launchConversationTurn, workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { getAdvisorTarget, workflowRuntimeCommand } from "@/lib/workflow-services";
import { withApiMutationOutcome } from "@/lib/api-request";
import { RuntimeManagementError } from "@/lib/runtime-service-client";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const params = new URL(request.url).searchParams;
    const query = z.string().trim().max(120).parse(params.get("q") ?? "");
    const before = params.has("before") ? conversationCursorSchema.parse({
      id: params.get("before"), updatedAt: params.get("date"), pinned: params.get("pinned") === "true",
    }) : undefined;
    const target = params.get("view") === "advisor" ? await getAdvisorTarget(auth.access.repositoryId) :
      params.has("targetId") ? conversationTargetSchema.parse({ kind: params.get("targetKind"), id: params.get("targetId") }) : undefined;
    const filters = conversationFiltersSchema.parse({
      state: params.get("state") ?? undefined, status: params.get("status") ?? undefined, category: params.get("category") ?? undefined,
    });
    const scope = workflowRepositoryContext(auth.access);
    const list = await workflowRuntimeCommand<ConversationList>({ operation: "conversations.list", repositoryId: scope.repositoryId,
      scope, query, target, before, filters, actorId: auth.access.githubId });
    return Response.json(list, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function POST(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return withApiMutationOutcome(auth, "rejected");
  let input: z.infer<typeof conversationSubmissionSchema>;
  try {
    input = conversationSubmissionSchema.parse(await readBoundedJson(request, 400_000));
  } catch (error) { return withApiMutationOutcome(workflowError(error), "rejected"); }
  try {
    const advisorShortcut = new URL(request.url).searchParams.get("view") === "advisor" ? true : undefined;
    const launched = await launchConversationTurn(auth.access, input, undefined, advisorShortcut, [], { ...auth, request });
    return Response.json(launched, { status: launched.replay ? 200 : 201, headers: noStoreHeaders });
  } catch (error) {
    const response = workflowError(error);
    return error instanceof RuntimeManagementError && (error.operation === "conversations.prepare" ||
      error.operation === "runs.launch" && (error.code.startsWith("file_") || error.code === "advisor_selection_changed")) &&
      error.observation.authenticated === true && error.observation.result === "operation_rejected" &&
      !error.observation.execution ? withApiMutationOutcome(response, "rejected") : response;
  }
}
