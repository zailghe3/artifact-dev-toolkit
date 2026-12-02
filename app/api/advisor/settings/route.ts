import { z } from "zod";
import { advisorSettingsRecordSchema, advisorSettingsSchema } from "@/adt-runtime/src/operational-settings-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { createWorkflowDefinitionRepository, getAdvisorSettingsStore } from "@/lib/workflow-services";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";

const selection = z.object({
  workflowId: advisorSettingsSchema.shape.workflowId.unwrap(),
  revision: advisorSettingsRecordSchema.shape.revision,
}).strict();

export async function PUT(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const { workflowId, revision } = selection.parse(await readBoundedJson(request, 2048));
    const repository = createWorkflowDefinitionRepository(auth.access);
    const store = await getAdvisorSettingsStore(auth.access.repositoryId);
    const [workflow, current] = await Promise.all([repository.getWorkflow(workflowId), store.read()]);
    if (!workflow) throw new Error("advisor_workflow_missing");
    const saved = await store.save({ ...current.settings, workflowId }, revision);
    return Response.json({ workflowId: saved.settings.workflowId, revision: saved.revision }, { headers: noStoreHeaders });
  } catch (error) {
    return workflowError(error);
  }
}
