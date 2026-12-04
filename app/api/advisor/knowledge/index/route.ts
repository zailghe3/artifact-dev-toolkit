import { z } from "zod";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { knowledgeError } from "@/lib/advisor-knowledge-http";
import { knowledgeRepositoryContext } from "@/lib/advisor-knowledge-services";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

async function operate(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: request.method === "POST" });
  if (auth instanceof Response) return auth;
  try {
    const action = request.method === "GET" ? "status" :
      z.object({ action: z.enum(["refresh", "rebuild"]) }).strict().parse(await readBoundedJson(request, 512)).action;
    const scope = knowledgeRepositoryContext(auth.access);
    return Response.json(await workflowRuntimeCommand({ operation: "knowledge.index", repositoryId: scope.repositoryId, scope,
      actor: auth.session.login, actorId: auth.session.githubId, action }), { headers: noStoreHeaders });
  } catch (error) {
    return knowledgeError(error);
  }
}

export const GET = operate;
export const POST = operate;
