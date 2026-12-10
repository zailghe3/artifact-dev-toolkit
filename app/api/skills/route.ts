import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { createSkillRepository } from "@/lib/skill-repository";
import { workflowError } from "@/lib/workflow-http";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try { return Response.json(await createSkillRepository(auth.access).list(), { headers: noStoreHeaders }); }
  catch (error) { return workflowError(error); }
}
