import { createHash } from "node:crypto";
import { notificationCursorSchema, notificationUpdateSchema } from "../../../adt-runtime/src/execution-notification-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRepositoryContext } from "@/lib/workflow-run-admission";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

async function notifications(request: Request, update: boolean) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const raw = new URL(request.url).searchParams.get("before");
    const scope = workflowRepositoryContext(auth.access);
    const result = await workflowRuntimeCommand({
      operation: "notifications", repositoryId: scope.repositoryId, scope,
      actor: { githubId: auth.access.githubId, login: auth.access.login },
      before: raw === null ? undefined : notificationCursorSchema.parse(Number(raw)),
      update: update ? notificationUpdateSchema.parse(await readBoundedJson(request, 512)) : undefined,
    });
    const body = JSON.stringify(result);
    const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
    const headers = { ...noStoreHeaders, etag };
    if (!update && request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, "content-type": "application/json; charset=utf-8" } });
  } catch (error) { return workflowError(error); }
}

export const GET = (request: Request) => notifications(request, false);
export const PATCH = (request: Request) => notifications(request, true);
