import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { GitHubWorkflowDefinitionRepository } from "./workflow-definition-repository.ts";
import { GitHubWorkflowConnectionDefinitionRepository } from "./workflow-connection-definition-repository.ts";

export function githubContentsRequest(access: RepositoryAccessContext) {
  const branch = process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? "main";
  return async (path: string, init?: RequestInit) => {
    const writing = Boolean(init?.method && init.method !== "GET");
    const credential = await access.installationCredentialProvider(writing ? "write" : "read");
    const url = new URL(`https://api.github.com/repos/${encodeURIComponent(access.owner)}/${encodeURIComponent(access.repo)}${path}`);
    if (!writing) url.searchParams.set("ref", branch);
    const body = writing && typeof init?.body === "string"
      ? JSON.stringify({ ...JSON.parse(init.body), branch }) : init?.body;
    return fetch(url, { ...init, body, headers: {
      accept: "application/vnd.github+json", authorization: `Bearer ${credential.token}`,
      "user-agent": "artifact-dev-toolkit", ...init?.headers,
    } });
  };
}

export function createWorkflowDefinitionRepository(access: RepositoryAccessContext) {
  return new GitHubWorkflowDefinitionRepository(githubContentsRequest(access));
}

export function createWorkflowConnectionDefinitionRepository(access: RepositoryAccessContext) {
  return new GitHubWorkflowConnectionDefinitionRepository(githubContentsRequest(access));
}
