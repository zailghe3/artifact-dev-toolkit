import { noStoreHeaders } from "./auth-core.ts";
import { ARTIFACT_VALIDATION_TIMEOUT_MS, GitHubRequestTimeoutError, withGitHubDeadline } from "./github-request.ts";
import { artifactReadDiagnostic, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError } from "./artifact-repository.ts";
import type { ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import type { RepositoryDiagnostics } from "./repository-diagnostics.ts";

// A separate observational request: no Runtime/Runner calls or catalogue mutation.
export async function artifactValidationRequest<T>(request: Request, authorize: (request: Request) => Promise<T | Response>, validate: (session: T, signal: AbortSignal) => Promise<RepositoryDiagnostics["validation"]>, timeoutMs = ARTIFACT_VALIDATION_TIMEOUT_MS) {
  const operationId = crypto.randomUUID(), started = Date.now();
  let authorized = false;
  try {
    return await withGitHubDeadline(async signal => {
      const session = await authorize(request);
      if (session instanceof Response) return session;
      authorized = true;
      const validation = await validate(session, signal);
      console.info(JSON.stringify({event:"artifact_repository_operation",operationId,operation:"validation",stage:"diagnostic_validation",outcome:validation.state === "unavailable" ? "failure" : "success",elapsedMs:Date.now()-started,mutation:"not_attempted"}));
      return Response.json({validation}, {headers:noStoreHeaders});
    }, timeoutMs, request.signal);
  } catch (failure) {
    const executionDiagnostic: ExecutionFailureEvidence | undefined = !authorized ? undefined
      : failure instanceof GitHubRequestTimeoutError ? { cause: "timeout", component: "worker" }
      : failure instanceof ArtifactRepositoryContentError || failure instanceof ArtifactRepositoryUnavailableError
        ? artifactReadDiagnostic(failure) : undefined;
    console.error(JSON.stringify({event:"artifact_repository_operation",operationId,operation:"validation",stage:"diagnostic_validation",
      outcome:"failure",category:"validation_unavailable",cause:executionDiagnostic?.cause,elapsedMs:Date.now()-started,mutation:"not_attempted"}));
    return Response.json({validation:{state:"unavailable",reason:"repository_unavailable"},
      error:"Repository validation is unavailable.",code:"validation_unavailable",
      ...(authorized?{requestId:operationId,executionDiagnostic}:{})}, {status:503, headers:noStoreHeaders});
  }
}
