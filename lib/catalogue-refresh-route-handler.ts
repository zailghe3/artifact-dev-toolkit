import { z } from "zod";
import { noStoreHeaders } from "./auth-core.ts";
import { artifactReadDiagnostic, ArtifactRepositoryAccessError, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError } from "./artifact-repository.ts";
import { withApiMutationOutcome } from "./api-request.ts";
import { readBoundedText } from "./bounded-json.ts";
import type { ArtifactCatalogueResult } from "./artifact-catalogue.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";

type Authorization = { access: RepositoryAccessContext };
export type CatalogueRefreshDependencies = { authorize(request: Request): Promise<Authorization | Response>; refresh(access: RepositoryAccessContext, full: boolean): Promise<ArtifactCatalogueResult | undefined> };
const invalid = () => withApiMutationOutcome(
  Response.json({ error: "Invalid refresh request", code: "validation_failed" }, { status: 400, headers: noStoreHeaders }), "rejected");

export async function handleCatalogueRefresh(request: Request, dependencies: CatalogueRefreshDependencies) {
  const authorization = await dependencies.authorize(request); if (authorization instanceof Response) return authorization;
  let input: unknown = {};
  try {
    const body = request.body ? await readBoundedText(request, 512) : "";
    if (body.length) input = JSON.parse(body);
  } catch {
    return invalid();
  }
  const parsed = z.object({ full: z.boolean().optional() }).strict().safeParse(input); if (!parsed.success) return invalid();
  try {
    const result = await dependencies.refresh(authorization.access, parsed.data.full ?? false);
    if (!result) return withApiMutationOutcome(
      Response.json({ error: "Catalogue refresh is unavailable for the local file backend", code: "refresh_unsupported" }, { status: 409, headers: noStoreHeaders }), "rejected");
    const { revision, refreshedAt, cacheState, staleReason, staleDiagnostic, cacheDiagnostic } = result;
    return Response.json({ revision, refreshedAt, cacheState, staleReason, staleDiagnostic, cacheDiagnostic }, { headers: noStoreHeaders });
  } catch (error) {
    if (error instanceof ArtifactRepositoryAccessError) return Response.json({ error: "Repository access denied", code: "repository_access_denied" }, { status: 403, headers: noStoreHeaders });
    if (error instanceof ArtifactRepositoryUnavailableError) return Response.json({ error: "Artifact repository temporarily unavailable",
      code: "repository_unavailable", executionDiagnostic: artifactReadDiagnostic(error) }, { status: 503, headers: noStoreHeaders });
    if (error instanceof ArtifactRepositoryContentError) return Response.json({ error: "The catalogue could not read an Artifact.",
      code: "artifact_repository_invalid", executionDiagnostic: artifactReadDiagnostic(error) }, { status: 422, headers: noStoreHeaders });
    return Response.json({ error: "Catalogue refresh failed", code: "refresh_failed" }, { status: 500, headers: noStoreHeaders });
  }
}
