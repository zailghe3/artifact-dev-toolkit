import { browserModels, requireOllamaBrowser, type BrowserBridgeRequest } from "./ollama-browser-admission.ts";
import { validateProviderModelCompatibility } from "./provider-connection-types.ts";
import { assertFrozenAgentTeam, resolveAgentTeam } from "./agent-team-admission.ts";
import { validateAgentForConnection } from "./workflow-definitions.ts";
import type { NodeSkillSelection } from "../adt-runtime/src/skill-contract.ts";
import { freezeRunSkills, sameSkillSelections, skillSelections } from "./skill-admission.ts";
import { createSkillRepository } from "./skill-repository.ts";
import { fileSelectionReceipt, type AttachmentSelection } from "../adt-runtime/src/file-contract.ts";
import { authorizeHistoricalGitReferences, isGitReference, resolveGitReferences } from "./conversation-git-references.ts";
import { NextResponse } from "next/server";
import { conversationRunKey, type ConversationSubmission, type ConversationTarget } from "../adt-runtime/src/conversation-contract.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { DEFAULT_ARTIFACT_ROOT } from "./artifact-contract.ts";
import { assertReadOnlyExecution, assertRunExecutionPolicy, assertWorkflowPolicyCommissioned, requiredExecutionPolicy, sameRepositoryContext } from "./workflow-execution-policy.ts";
import { newLangGraphWorkflowRun, type WorkflowRun } from "./workflow-storage.ts";
import { validateWorkflowRunAdmissionSources, validateAgentConnectionOptions, workflowAgentReferences, compileWorkflowV2ExecutionPlan,
  composeVersionedWorkflowV2, workflowDefinitionSchema, AGENT_MASTER_PROMPT_MAX_LENGTH } from "./workflow-definitions.ts";
import { resolveWorkflowRunConnectionSnapshot } from "./workflow-run-connection-snapshots.ts";
import * as services from "./workflow-services.ts";
import { workflowError } from "./workflow-http.ts";
import { getArtifactWithRevision } from "./artifacts.ts";
import { freezeSecurityProfiles } from "./security-profile-authority.ts";
import { freezeAuthorizedMcpTools } from "./mcp-tool-authority.ts";
import { noStoreHeaders } from "./auth-core.ts";
import type { ConversationPreparation } from "./conversation-types.ts";

export type WorkflowStartInput = { workflowId: string; initialInput: string; idempotencyKey: string; files?: AttachmentSelection[]; fileContextAcknowledged?: true; skillSelections?: NodeSkillSelection[] };
const defaults = { ...services, getArtifactWithRevision, createSkillRepository };
type Dependencies = Partial<typeof defaults>;

export function workflowRepositoryContext(access: RepositoryAccessContext) {
  return { repositoryId: access.repositoryId, installationId: access.installationId, owner: access.owner,
    repository: access.repo, branch: process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? "main", root: DEFAULT_ARTIFACT_ROOT };
}

function assertWorkflowReplay(run: WorkflowRun, access: RepositoryAccessContext, body: WorkflowStartInput) {
  if (!sameRepositoryContext(run.repositoryContext, workflowRepositoryContext(access)) || run.initialInput !== body.initialInput ||
      run.workflowId !== body.workflowId || run.advisorContext || !sameSkillSelections(run.skillSnapshot?.selections, body.skillSelections)) throw new Error("workflow_idempotency_conflict");
  assertRunExecutionPolicy(run);
}

/** Resolve current Git definitions through the same admission boundary for both target types. */
export async function resolveWorkflowRunSnapshot(access: RepositoryAccessContext, target: ConversationTarget,
  initialInput: string, idempotencyKey: string, dependencies: Dependencies = {}, advisorShortcut?: true, selections: NodeSkillSelection[] = []) {
  const service = { ...defaults, ...dependencies };
  const repo = service.createWorkflowDefinitionRepository(access);
  const allWorkflows = target.kind === "workflow" ? await repo.listWorkflows() : [];
  const single = target.kind === "agent" ? await repo.getAgent(target.id) : undefined;
  if (target.kind === "agent" && !single) throw new Error("missing_agent");
  const versioned = single ? {
    fileSha: single.fileSha,
    definition: workflowDefinitionSchema.parse({ schemaVersion: 2,
      id: `agent-${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target.id))).toString("hex")}`,
      name: single.definition.name, description: single.definition.description, status: "draft",
      nodes: [{ id: "respond", blockType: "agent", blockVersion: 1, config: { agentId: single.definition.id } }],
      edges: [], limits: { maxStepExecutions: 1 },
    }),
  } : allWorkflows.find(item => item.definition.id === target.id);
  if (!versioned) throw new Error(advisorShortcut ? "advisor_workflow_missing" : "missing_workflow");

  const composed = composeVersionedWorkflowV2(versioned, allWorkflows), definition = composed.workflow;
  const versions = single ? [single] : await Promise.all([...new Set(workflowAgentReferences(definition))].map(agentId => repo.getAgent(agentId)));
  if (versions.some(item => !item)) throw new Error("missing_agent");
  const { agents, specialists } = await resolveAgentTeam(versions.map(item => item!), id => repo.getTeamAgent ? repo.getTeamAgent(id) : repo.getAgent(id));
  const agentSnapshots = Object.fromEntries(agents.map(item => [item.definition.id, item.definition]));
  const policySources = { workflowId: versioned.definition.id, semanticWorkflowSnapshot: versioned.definition,
    compositionSnapshot: composed.composition, agentSnapshots };
  assertWorkflowPolicyCommissioned(policySources, advisorShortcut);
  const policy = requiredExecutionPolicy(policySources);
  const catalog = policy ? undefined : await service.readCodexRunnerCatalog(access.repositoryId);
  const identities = policy ? await service.listWorkflowConnectionIdentityDescriptors(access)
    : await service.listWorkflowConnectionDescriptors(catalog, access);
  if (policy) assertReadOnlyExecution(compileWorkflowV2ExecutionPlan(definition, Object.values(agentSnapshots)), Object.values(agentSnapshots), identities);
  const available = identities.filter(item => item.enabled);
  const plan = await validateWorkflowRunAdmissionSources(definition, Object.values(agentSnapshots), identities, new Set(available.map(item => item.key)),
    new Set((catalog?.environments ?? []).filter(item => item.enabled && item.ready && item.managedRepository === true).map(item => item.key)), Boolean(policy));
  const validated = await Promise.all(agents.map(async item => {
    const descriptor = available.find(connection => connection.key === item.definition.connectionKey);
    if (!descriptor && identities.some(connection => connection.key === item.definition.connectionKey &&
        connection.adapter === "ollama-browser")) throw new Error("ollama_browser_runtime_unavailable");
    if (!descriptor) throw new Error(`connection_unavailable:${item.definition.connectionKey}`);
    if (specialists.has(item.definition.id) && !["openai-agents", "anthropic-messages", "ollama-chat", "ollama-browser", "codex-runner"].includes(descriptor.adapter))
      throw new Error(`agent_team_provider_incompatible:${item.definition.id}`);
    let agent = specialists.has(item.definition.id) ? validateAgentForConnection(item.definition, descriptor)
      : validateAgentConnectionOptions(item.definition, descriptor);
    if (specialists.has(agent.id)) validateProviderModelCompatibility(descriptor.adapter,descriptor.defaultModel,agent.adapterOptions,true,
      Boolean(agent.tools?.length || agent.skills?.length || agent.team || agent.planning));
    if (specialists.has(agent.id) && descriptor.adapter === "codex-runner" &&
      (agent.adapterOptions as {continueFrom?:unknown}).continueFrom)
      throw new Error(`agent_team_provider_incompatible:${agent.id}`);
    if (agent.prompt.source === "artifact") {
      const resolved = await service.getArtifactWithRevision(access, agent.prompt.artifactId);
      if (!resolved) throw new Error("prompt_not_found");
      if (resolved.artifact.type !== "prompt") throw new Error("prompt_not_prompt_artifact");
      if (resolved.artifact.body.length > AGENT_MASTER_PROMPT_MAX_LENGTH) throw new Error("prompt_too_large");
      agent = { ...agent, masterPrompt: resolved.artifact.body };
    }
    return { ...item, definition: agent };
  }));
  const managedCodeRepositoryContexts = Object.fromEntries(await Promise.all(validated.filter(item =>
    available.find(connection => connection.key === item.definition.connectionKey)?.adapter === "codex-runner" &&
    (item.definition.adapterOptions as { managedGit?: boolean }).managedGit === true).map(async item => {
    const environmentKey = (item.definition.adapterOptions as { environmentKey: string }).environmentKey;
    return [item.definition.id, await service.resolveManagedCodeRepository(environmentKey, access.repositoryId)];
  })));
  const vault = await service.getProviderCredentialVault(access.repositoryId);
  const mcpToolSnapshots = await freezeAuthorizedMcpTools(access.repositoryId, validated.map(item => item.definition),
    service.createToolDefinitionRepository(access), vault, await service.getMcpPolicyAuthority(access.repositoryId));
  const securityProfileSnapshots = await freezeSecurityProfiles(access.repositoryId, validated.map(item => item.definition),
    service.createSecurityProfileDefinitionRepository(access), vault);
  const providerStore = await service.getWorkflowProviderConnectionStore(access);
  const connections = await Promise.all([...new Set(validated.map(item => item.definition.connectionKey))].map(key =>
    resolveWorkflowRunConnectionSnapshot(available.find(connection => connection.key === key)!, providerStore)));

  const run = newLangGraphWorkflowRun({
    id: crypto.randomUUID(), revision: versioned.fileSha, workflow: versioned.definition, compositionSnapshot: composed.composition,
    executionPlan: plan, agents: validated.map(item => item.definition),
    agentRevisions: Object.fromEntries(validated.map(item => [item.definition.id, item.fileSha])),
    connections, mcpToolSnapshots, securityProfileSnapshots, managedCodeRepositoryContexts,
    repositoryContext: workflowRepositoryContext(access), initialInput, clientIdempotencyKey: idempotencyKey, executionPolicy: policy,
  });
  const skillSnapshot = await freezeRunSkills(run, selections, target.kind === "agent", service.createSkillRepository(access));
  if (skillSnapshot) run.skillSnapshot = skillSnapshot;
  assertRunExecutionPolicy(run);
  assertFrozenAgentTeam(run);
  return run;
}

export async function launchWorkflowRun(access: RepositoryAccessContext, body: WorkflowStartInput, dependencies: Dependencies = {}, bridge?: BrowserBridgeRequest) {
  const service = { ...defaults, ...dependencies };
  try {
    const storage = await service.getWorkflowRunStorage(access.repositoryId);
    const existing = await storage.findRunByIdempotencyKey(body.idempotencyKey);
    if (existing && JSON.stringify(existing.files?.map(fileSelectionReceipt) ?? []) !== JSON.stringify(body.files ?? []))
      throw new Error("workflow_idempotency_conflict");
    if (existing?.run.browserOllama) {
      const binding = await requireOllamaBrowser(bridge, []);
      if (binding.id !== existing.run.browserOllama.id) throw new Error("workflow_idempotency_conflict");
    }
    const detail = existing ?? await (async () => {
      const run = await resolveWorkflowRunSnapshot(access, { kind: "workflow", id: body.workflowId },
        body.initialInput, body.idempotencyKey, dependencies, undefined, body.skillSelections);
      await bindOllama(run, bridge);
      return storage.createRun(run, access.githubId, body.files, body.fileContextAcknowledged);
    })();
    assertWorkflowReplay(detail.run, access, body);
    return NextResponse.json({ runId: detail.run.id, url: `/workflows/runs/${detail.run.id}`, launchState: "accepted" },
      { status: existing ? 200 : 201, headers: noStoreHeaders });
  } catch (error) {
    return workflowError(error);
  }
}

export async function launchConversationTurn(access: RepositoryAccessContext, submission: ConversationSubmission, dependencies: Dependencies = {}, advisorShortcut?: true, selections: NodeSkillSelection[] = [], bridge?: BrowserBridgeRequest) {
  const service = { ...defaults, ...dependencies };
  const scope = workflowRepositoryContext(access);
  const prepared = await service.workflowRuntimeCommand<ConversationPreparation>({
    operation: "conversations.prepare", repositoryId: scope.repositoryId, scope, submission, advisorShortcut,
    ...(submission.fork ? { historicalContext: true } : {}),
  });
  if (prepared && "replay" in prepared) return prepared;
  if (submission.fork && !prepared) throw new Error("conversation_runtime_unavailable");
  if (prepared) await authorizeHistoricalGitReferences(access, prepared.historicalGitReferences);
  const run = await resolveWorkflowRunSnapshot(access, submission.target, submission.message, conversationRunKey(submission), dependencies, advisorShortcut && !submission.after && !submission.fork ? true : undefined, skillSelections(submission.settings));
  await bindOllama(run, bridge);
  const references = await resolveGitReferences(access, (submission.references ?? []).filter(isGitReference));
  return (await service.getWorkflowRunStorage(access.repositoryId)).createConversationRun(run, submission, access.githubId,
    references.length ? references : undefined, prepared?.historicalGitReferences, advisorShortcut);
}

async function bindOllama(run: WorkflowRun, bridge?: BrowserBridgeRequest) {
  const models = browserModels(Object.values(run.connectionSnapshots));
  if (models.length) run.browserOllama = await requireOllamaBrowser(bridge, models);
}
