import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { runnerOperationalFailure } from "@/lib/codex-runner-actions";
import { runnerControlActionSchema } from "@/lib/codex-runner-operational-contract";
import { withApiMutationOutcome } from "@/lib/api-request";
import { getRuntimeCodexRunnerClient } from "@/lib/workflow-services";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const client = await getRuntimeCodexRunnerClient(auth.access.repositoryId);
    return Response.json(await client.controlStatus(), { headers: noStoreHeaders });
  } catch (error) {
    return runnerOperationalFailure(error, "Runner execution controls are unavailable.");
  }
}

export async function POST(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  const input = runnerControlActionSchema.safeParse(await readBoundedJson(request, 512).catch(() => undefined));
  if (!input.success) {
    return withApiMutationOutcome(Response.json({ error: "invalid_request" }, { status: 400, headers: noStoreHeaders }), "rejected");
  }

  try {
    const client = await getRuntimeCodexRunnerClient(auth.access.repositoryId);
    const result = input.data.action === "emergency-stop" ? await client.emergencyStop() : await client.resume();
    return Response.json(result, { headers: noStoreHeaders });
  } catch (error) {
    return runnerOperationalFailure(error, "The Runner control operation could not be verified.");
  }
}
