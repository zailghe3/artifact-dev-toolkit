import {withApiMutationOutcome} from "./api-request.ts";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution.ts";
import { noStoreHeaders } from "./auth-core.ts";
import {
ArtifactMutationUncertainError, ArtifactDuplicateError, ArtifactNotFoundError, ArtifactRepositoryAccessError, ArtifactRepositoryConfigurationError,
  ArtifactRepositoryUnavailableError, ArtifactSecretRejectedError, ArtifactWriteAuthenticationError,
  ArtifactWriteConflictError, ArtifactWritePermissionError, ArtifactWriteValidationError,
  ArtifactWriteTooLargeError, ArtifactRepositoryContentError,
} from "./artifact-repository.ts";

function json(body: unknown, status: number) { return Response.json(body, { status, headers: noStoreHeaders }); }

function rejected(body:unknown,status:number){return withApiMutationOutcome(json(body,status),"rejected")}

export function artifactReadDiagnostic(error:ArtifactRepositoryUnavailableError|ArtifactRepositoryContentError){
 return executionFailureEvidenceSchema.safeParse({
  component:"github",
  cause:error instanceof ArtifactRepositoryContentError?error.parseCode??"response_schema_invalid":error.causeCode??"http_rejected",
  upstreamStatus:error instanceof ArtifactRepositoryUnavailableError?error.status:undefined,
  outcome:error instanceof ArtifactMutationUncertainError?"unconfirmed":undefined,
 }).data;
}

export function artifactWriteErrorResponse(error: unknown) {
  if (error instanceof ArtifactWriteTooLargeError) return rejected({ error: "Artifact exceeds the maximum allowed size", code: "artifact_too_large" }, 413);
  if (error instanceof ArtifactWriteValidationError) return rejected({ error: "Artifact input is invalid", code: "validation_failed" }, 400);
  if (error instanceof ArtifactSecretRejectedError) return rejected({ error: "Artifact content failed the secret safety check", code: "secret_rejected" }, 400);
  if (error instanceof ArtifactWriteAuthenticationError || error instanceof ArtifactRepositoryAccessError) return json({ error: "GitHub repository authentication failed", code: "repository_authentication_failed" }, 401);
  if (error instanceof ArtifactWritePermissionError) return rejected({ error: "GitHub App write permission is required", code: "write_permission_required" }, 403);
  if (error instanceof ArtifactNotFoundError) return rejected({ error: "Artifact not found", code: "artifact_not_found" }, 404);
  if (error instanceof ArtifactDuplicateError) return rejected({ error: "Artifact ID or path already exists", code: "duplicate_artifact" }, 409);
  if (error instanceof ArtifactWriteConflictError) return rejected({ error: "Artifact changed since it was loaded", code: "write_conflict" }, 409);
  if (error instanceof ArtifactMutationUncertainError) return json({ error: "GitHub may have saved this change. Refresh the library and check GitHub before submitting again.", code: "mutation_uncertain", executionDiagnostic:artifactReadDiagnostic(error) }, 503);
  if (error instanceof ArtifactRepositoryUnavailableError) return json({ error: "Artifact repository temporarily unavailable", code: "repository_unavailable",
    executionDiagnostic:artifactReadDiagnostic(error) }, 503);
  if(error instanceof ArtifactRepositoryContentError)return json({error:"The Artifact could not be decoded.",code:"artifact_repository_invalid",
    executionDiagnostic:artifactReadDiagnostic(error)},422);
  if (error instanceof ArtifactRepositoryConfigurationError) return json({ error: "Artifact repository is not configured for writes", code: "repository_configuration" }, 500);
  return json({ error: "Artifact could not be written", code: "internal_error" }, 500);
}
