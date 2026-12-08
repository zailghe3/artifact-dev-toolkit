import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { conditionV2ConfigSchema, conditionSampleSchema, evaluateConditionV2, workflowDataMessages } from "../../../../adt-runtime/src/workflow-condition.ts";
import { WorkflowDataError } from "../../../../adt-runtime/src/workflow-structured-data.ts";
import { z } from "zod";

const requestSchema = z.object({config:conditionV2ConfigSchema,sample:conditionSampleSchema}).strict();
const json = (value:unknown, status=200) => Response.json(value,{status,headers:noStoreHeaders});

export async function POST(request:Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  let payload: unknown;
  try { payload = await readBoundedJson(request,300_000); }
  catch { return json({message:"Enter valid sample data within the request size limit."},400); }
  const parsed = requestSchema.safeParse(payload);
  if (!parsed.success) return json({message:parsed.error.issues[0]?.message ?? "Check your configuration and sample data."},400);
  const {config,sample} = parsed.data;
  try {
    const value = evaluateConditionV2(config,sample);
    return json({value,route:value ? "true" : "false"});
  } catch (error) {
    if (!(error instanceof WorkflowDataError)) return json({message:"The Condition test could not run."},500);
    return json({route:config.errorRoute ? "error" : "fail Run",category:error.code,message:workflowDataMessages[error.code]});
  }
}
