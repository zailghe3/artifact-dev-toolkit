import { z } from "zod";
import { knowledgeSettingsInputSchema } from "@/adt-runtime/src/knowledge-search-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { knowledgeRepositoryContext } from "@/lib/advisor-knowledge-services";
import { knowledgeError } from "@/lib/advisor-knowledge-http";
import { createWorkflowConnectionDefinitionRepository } from "@/lib/workflow-definition-access";
import { requireProviderConnectionType } from "@/lib/provider-connection-types";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

async function operate(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: request.method === "PUT" });
  if (auth instanceof Response) return auth;
  const { access, session } = auth;
  const scope = knowledgeRepositoryContext(access);
  try {
    if (request.method === "PUT") {
      const change = z.object({ input: knowledgeSettingsInputSchema,
        revision: z.number().int().positive().max(2_147_483_646) }).strict().parse(await readBoundedJson(request, 2048));
      const result = await workflowRuntimeCommand({ operation: "knowledge.settings", repositoryId: access.repositoryId,
        scope, actorId: session.githubId, change });
      return Response.json(result, { headers: noStoreHeaders });
    }
    const [record, definitions] = await Promise.all([
      workflowRuntimeCommand<Record<string, unknown>>({ operation: "knowledge.settings", repositoryId: access.repositoryId,
        scope, actorId: session.githubId }),
      createWorkflowConnectionDefinitionRepository(access).listConnections(),
    ]);
    const connections = definitions.flatMap(({ definition }) => {
      const descriptor = requireProviderConnectionType(definition.runtime);
      return descriptor.capabilities.embeddings ? [{
        id: definition.id, name: definition.name, provider: descriptor.id === "ollama-chat" ? "ollama" : "openai",
      }] : [];
    });
    return Response.json({ ...record, connections }, { headers: noStoreHeaders });
  } catch (error) {
    return knowledgeError(error);
  }
}

export const GET = operate;
export const PUT = operate;
