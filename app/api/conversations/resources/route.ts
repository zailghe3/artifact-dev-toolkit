import { z } from "zod";
import { referenceKinds } from "../../../../adt-runtime/src/conversation-reference-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { searchGitReferences } from "@/lib/conversation-git-references";
import { workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const params = new URL(request.url).searchParams;
    const kind = z.enum(referenceKinds).parse(params.get("kind"));
    const query = z.string().trim().max(120).parse(params.get("q") ?? "");
    const scope = workflowRepositoryContext(auth.access);
    const items = kind === "agent" || kind === "workflow" || kind === "artifact" || kind === "knowledge"
      ? await searchGitReferences(auth.access, kind, query)
      : await workflowRuntimeCommand({ operation: "conversations.references", repositoryId: scope.repositoryId, scope,
        actorId: auth.access.githubId, kind, query });
    return Response.json(items, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
