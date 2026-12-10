import { z } from "zod";
import { skillRevisionSchema } from "../../../../adt-runtime/src/skill-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { withApiMutationOutcome } from "@/lib/api-request";
import { createSkillRepository, decodeSkillBase64, skillFileInputSchema } from "@/lib/skill-repository";
import { exportSkillArchive } from "@/lib/skill-archive";
import { MAX_SKILL_FILES, MAX_SKILL_PACKAGE_BYTES, SkillError } from "@/lib/skill-package";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";

type Context = { params: Promise<{ id: string }> };
const payload = z.object({ revision: skillRevisionSchema.nullable(), files: skillFileInputSchema.max(MAX_SKILL_FILES).nullable() }).strict();

export async function GET(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const { id } = await context.params;
    const params = new URL(request.url).searchParams;
    const expected = params.get("revision");
    const skill = await createSkillRepository(auth.access).read(id, undefined, expected === null ? undefined : skillRevisionSchema.parse(expected));
    if (params.get("download") === "1") {
      return new Response(Buffer.from(exportSkillArchive(skill)), { headers: { ...noStoreHeaders, "Content-Type": "application/x-tar",
        "Content-Disposition": `attachment; filename="${skill.id}.tar"`, "X-Content-Type-Options": "nosniff" } });
    }
    return Response.json({ ...skill, files: skill.files.map(({ path, bytes, executable }) => ({
      path, executable, contents: Buffer.from(bytes).toString("base64"),
    })) }, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function PUT(request: Request, context: Context) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const { id } = await context.params;
    const change = payload.parse(await readBoundedJson(request, 2 * MAX_SKILL_PACKAGE_BYTES));
    const files = change.files?.map(file => ({ path: file.path, bytes: decodeSkillBase64(file.contents), executable: file.executable })) ?? null;
    const result = await createSkillRepository(auth.access).write(id, change.revision, files, auth.session.login);
    return Response.json(result, { headers: noStoreHeaders });
  } catch (error) {
    const response = workflowError(error);
    return error instanceof SkillError && error.code !== "skill_mutation_uncertain" && response.status < 500
      ? withApiMutationOutcome(response, "rejected") : response;
  }
}
