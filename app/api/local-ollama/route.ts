import { z } from "zod";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { inspectOllamaBrowser, inspectOllamaRun, registerOllamaBrowser } from "@/lib/ollama-browser-admission";

import { getWorkflowRunStorage } from "@/lib/workflow-services";

const command = z.object({ action: z.enum(["connect", "reattach", "renew", "disconnect", "inspect"]) }).strict();

export async function POST(request: Request) {
  if (request.headers.get("Origin") !== new URL(request.url).origin)
    return Response.json({ error: "Repository authorisation required." }, { status: 403, headers: noStoreHeaders });
  try {
    const { action } = command.parse(await readBoundedJson(request, 256));
    const auth = await requireApiRepositoryAccess(request, { fresh: action !== "inspect" });
    if (auth instanceof Response) return auth;
    const input = { ...auth, request };
    const value = action === "connect" || action === "reattach" ? await registerOllamaBrowser(input, action === "reattach")
      : await inspectOllamaBrowser(input, action);
    return Response.json(value ?? { connected: false, waiting: false, models: [] }, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const runId = z.uuid().parse(new URL(request.url).searchParams.get("run"));
    const detail = await (await getWorkflowRunStorage(auth.access.repositoryId)).getRun(runId);
    const binding = detail?.run.browserOllama;
    const value = binding && binding.repositoryId === auth.access.repositoryId
      ? await inspectOllamaRun(binding, runId) : undefined;
    return Response.json(value ? { ...value, id: binding!.id } : null, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
