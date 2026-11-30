import { z } from "zod";
import { noStoreHeaders, type SessionRecord } from "./auth-core.ts";
import { artifactWriteErrorResponse } from "./artifact-write-http.ts";
import { withApiMutationOutcome } from "./api-request.ts";
import { readBoundedJson } from "./bounded-json.ts";
import { MAX_SERIALIZED_ARTIFACT_BYTES } from "./artifact-contract.ts";
import type { Artifact, CreateVariationResult } from "./artifact-repository.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";

const payloadSchema = z.object({ title: z.string().trim().optional(), body: z.string().trim().min(1) });
type Authorization = { access: RepositoryAccessContext; session: SessionRecord } | Response;

export type VariationRouteDependencies = {
  authorize(request: Request): Promise<Authorization>;
  loadArtifact(access: RepositoryAccessContext, id: string): Promise<Artifact | undefined>;
  persistVariation(access: RepositoryAccessContext, source: Artifact, body: string, actorLogin: string, title?: string): Promise<CreateVariationResult>;
};

function json(body: unknown, status: number) { return Response.json(body, { status, headers: noStoreHeaders }); }

export async function handleVariationPost(request: Request, id: string, dependencies: VariationRouteDependencies) {
  const authorization = await dependencies.authorize(request);
  if (authorization instanceof Response) return authorization;
  const payload = payloadSchema.safeParse(await readBoundedJson(request, MAX_SERIALIZED_ARTIFACT_BYTES * 6).catch(() => undefined));
  if (!payload.success) return withApiMutationOutcome(
    json({ error: "Artifact input is invalid", code: "validation_failed" }, 400), "rejected");
  let dispatched = false;
  try {
    const source = await dependencies.loadArtifact(authorization.access, id);
    if (!source) return withApiMutationOutcome(json({ error: "Artifact not found", code: "artifact_not_found" }, 404), "rejected");
    dispatched = true;
    const result = await dependencies.persistVariation(authorization.access, source, payload.data.body, authorization.session.login, payload.data.title);
    return json(result, 201);
  } catch (error) {
    const response = artifactWriteErrorResponse(error);
    return dispatched ? response : withApiMutationOutcome(response, "rejected");
  }
}
