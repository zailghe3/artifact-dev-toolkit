import { admitOllamaRelay, cancelOllamaRelay } from "./ollama-browser-runtime.ts";
import { browserOllamaBinding } from "../adt-runtime/src/ollama-browser-contract.ts";
import { TEAM_EXECUTION_VERSION } from "../adt-runtime/src/agent-team-contract.ts";
import { assertFrozenAgentTeam } from "./agent-team-admission.ts";
import {CodexRunnerWorkflowGateway,RunnerGatewayError} from "./codex-runner-workflow-gateway.ts";
import {acknowledgeCodexRegistration,exactCodexDelivery} from "./workflow-codex-integration.ts";
import { CODEX_INTEGRATION_VERSION, requiresCodexIntegration } from "./codex-integration-admission.ts";
import { SKILL_EXECUTION_VERSION } from "../adt-runtime/src/skill-contract.ts";
import { assertRunSkills, sameSkillSelections, skillSelections } from "./skill-admission.ts";
import { EVALUATOR_VERSION, usesDeterministicConditions } from "../adt-runtime/src/workflow-condition.ts";
import { selectedAdvisorWorkflowId } from "../adt-runtime/src/operational-settings-contract.ts";
import { fileSelectionReceipt } from "../adt-runtime/src/file-contract.ts";
import { ollamaVisionAvailable } from "../adt-runtime/src/ollama.ts";
import { freezeFileInputs, recordFileInputs, runFileDeliverables, runFileInputs } from "./file-execution.ts";
import { freezeKnowledgeContext, workflowKnowledgeContext } from "./workflow-knowledge-context.ts";
import { usesAdvisorBlocks, ADVISOR_WORKFLOW_VERSION } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { WorkflowProposals, workflowProposalActions } from "./workflow-proposals.ts";
import { verificationRunKey, assertVerificationWorkflow } from "./guided-implementation.ts";
import { admitHistoricalReferences, admitReferences, historicalGitReferences } from "./conversation-reference-admission.ts";
import { agentDigest } from "./agent-journal.ts";
import { validateConversationExecution } from "./conversation-execution.ts";
import { createWorkflowExecutionConnectionResolver } from "./workflow-worker-runtime.ts";
import { requireProviderConnectionType } from "./provider-connection-types.ts";
import { ResponseStreams } from "../adt-runtime/src/response-stream.ts";
import { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { readAdvisorSettings, recordManagementNonce } from "../adt-runtime/src/operational-settings.ts";
import { AUTH_WINDOW_MS } from "../adt-runtime/src/protocol.ts";
import type { Pool } from "../adt-runtime/src/postgres.ts";
import type { RuntimeRootKey } from "../adt-runtime/src/runtime-key.ts";
import { isRepositoryBrokerError, managedContextSchema, repositoryContextSchema, type RuntimeControlCommand } from "../adt-runtime/src/runtime-control-contract.ts";
import { postgresFailureCause } from "../adt-runtime/src/postgres.ts";
import { classifyTransportException } from "../adt-runtime/src/transport-diagnostics.ts";
import { CONVERSATION_RUN_KEY_PREFIX, conversationRunKey } from "../adt-runtime/src/conversation-contract.ts";
import { ConversationStore } from "./conversation-store.ts";
import { writingRunKey } from "../adt-runtime/src/writing-contract.ts";
import { WritingBlockStore } from "./writing-blocks.ts";
import { ExecutionNotifications } from "./execution-notifications.ts";
import { conversationContextSettings, planConversationContext } from "./conversation-context.ts";
import { summarizeConversation } from "./conversation-summaries.ts";
import { WorkflowResponseActions, knowledgeFromWorkflowAction } from "./workflow-response-actions.ts";
import { WorkflowRunContent } from "./workflow-run-content.ts";
import { workflowRunActivity } from "./workflow-run-activity.ts";
import { D1WorkflowRunStorage, type WorkflowD1Database } from "./workflow-d1-storage.ts";
import { WorkflowInteractions } from "./workflow-interactions.ts";
import { usesInteractiveBlocks, WORKFLOW_INTERACTION_VERSION } from "../adt-runtime/src/workflow-interaction-contract.ts";
import { assertInteractivePlanTopology, genericWorkflowExecutionPlanSchema } from "./workflow-definitions.ts";
import { D1ProviderCredentialVault } from "./provider-credential-vault.ts";
import { AgentJournal } from "./agent-journal.ts";
import { operateRuntimeTools } from "./runtime-tool-decisions.ts";
import { ToolPermissionStore } from "./tool-permission-store.ts";
import type { ToolPermission } from "../adt-runtime/src/tool-permissions-contract.ts";
import { GitHubToolDefinitionRepository } from "./tool-definition-repository.ts";
import { D1McpPolicyAuthority } from "./mcp-policy-authority.ts";
import { isLegacyRunReadOnly } from "./workflow-run-legacy.ts";
import { manualRetryEligibility, type RunRepositoryContext, type WorkflowRun } from "./workflow-storage.ts";
import { assertPublicationPolicy, assertRunExecutionPolicy, assertWorkflowPolicyCommissioned, sameRepositoryContext } from "./workflow-execution-policy.ts";
import { requestRepositoryCredential } from "./runtime-service-client.ts";
import { createWorkflowCoordinator, type WorkflowExecutionOptions } from "./runtime-workflow-execution.ts";
import { mcpServerDefinitionSchema } from "./tool-definitions.ts";
import type { PolicyHead } from "./mcp-policy-authority.ts";
import { beginWorkIqOAuth, completeWorkIqOAuth, WorkIqOAuthStateStore } from "./work-iq-oauth.ts";
import type { RepositoryCredential } from "./github-app.ts";
import { createRuntimeKnowledgeIndex, resolveKnowledgeEmbedder } from "./runtime-knowledge.ts";
import { readKnowledgeSettings, saveKnowledgeSettings } from "./knowledge-settings.ts";
import { createNativeAdtDataAccess } from "./adt-data-services.ts";
import { KnowledgeProposalStore } from "./advisor-knowledge-proposals.ts";
import { CodexRunnerError, getCodexRunnerClient } from "./codex-runner-client.ts";
import { runnerTransportCategory, runnerTransportFromEnvironment } from "./codex-runner-transport.ts";
import { fetchSwarmRunner } from "../adt-runtime/src/runner-fetch.ts";
import { ManagedPublicationFailure, managedPublicationFailure, managedPublicationTaskId, publishManagedPullRequest } from "./managed-pull-request-publication.ts";
import { parseStoredOperationDiagnostics, workflowOperationDiagnosticSchema } from "./workflow-operation-diagnostics.ts";

import { manageProviderConnection, providerDiagnosticFailure } from "./runtime-provider-management.ts";
import { RemoteOpenAIAgentsRuntime, RemoteRuntimeFailure } from "./adt-runtime-client.ts";
import { ProviderModelService } from "./provider-model-service.ts";
import { listOpenAIModels, validateOpenAIModel } from "./openai-models.ts";
import { listAnthropicModels, validateAnthropicModel } from "./anthropic-models.ts";
import { createWorkflowAdapterRegistry } from "./agent-runtime.ts";
import { securityProfileDefinitionSchema } from "./security-profile-definitions.ts";
import { assertWorkIqConfigurationMutable, parseWorkIqPrivateBundle, serializeWorkIqPrivateBundle, createWorkIqPrivateBundle } from "./work-iq-auth.ts";
import { z } from "zod";

export { createWorkflowCoordinator };

export type RuntimeApplicationOptions = {
  pool: Pool;
  files?: import("../adt-runtime/src/file-service.ts").CodexFileService & Pick<import("../adt-runtime/src/file-service.ts").FileService,"imagesForRun">;
  rootKey: RuntimeRootKey;
  activeKeyVersion: number;
  env: Record<string, string | undefined>;
  onError?: WorkflowExecutionOptions["onError"];
  providerFetcher?: typeof fetch;
  runnerFetcher?: typeof fetch;
  permissionFetcher?: typeof fetch;
};

export function createRuntimeApplication(options: RuntimeApplicationOptions) {
  const { pool, rootKey, activeKeyVersion, env } = options;
  const db = new PostgresWorkflowDatabase(pool);
  const permissionsFor = (repositoryId: number) => new ToolPermissionStore(db, env, repositoryId, options.permissionFetcher);
  const hasPermission = (repositoryId: number, actorId: number, role: ToolPermission) => permissionsFor(repositoryId).has(actorId, role);
  const runnerTransport = runnerTransportCategory(env.CODEX_RUNNER_TRANSPORT);
  const runnerFetcher = options.runnerFetcher ?? (runnerTransport === "swarm-internal" ? fetchSwarmRunner : undefined);
  const service = { base: env.ADT_RUNTIME_WORKER_URL, authSecret: env.ADT_RUNTIME_AUTH_SECRET };
  const credential = (context: RunRepositoryContext) => requestRepositoryCredential(service, { purpose: "artifacts", context });
  const vaultFor = (database: WorkflowD1Database, repositoryId: number) =>
    new D1ProviderCredentialVault(database, version => rootKey.vaultKey(repositoryId, version), activeKeyVersion, undefined, undefined, repositoryId);
  async function managedCredential(run: WorkflowRun, stepId: string, capability: "write" | "pull_requests") {
    assertPublicationPolicy(run);
    const plan = run.executionPlan;
    const node = plan && "planVersion" in plan ? plan.nodes.find(value => value.id === stepId) : undefined;
    if (node?.blockType !== "agent" || !run.repositoryContext) throw new Error("permission_denied");
    const context = run.managedCodeRepositoryContexts?.[node.config.agentId];
    if (!context) throw new Error("permission_denied");
    const record = await db.prepare("SELECT authority FROM managed_repository_authorities WHERE run_id=? AND agent_id=?")
      .bind(run.id, node.config.agentId).first<{ authority: string }>();
    if (!record) throw new Error("permission_denied");
    return requestRepositoryCredential(service, {
      purpose: "publication", scope: run.repositoryContext, runId: run.id, context, capability, authority: record.authority,
    });
  }

  function toolRepository(context: RunRepositoryContext) {
    return new GitHubToolDefinitionRepository(async path => {
      const token = await credential(context);
      const url = new URL(`https://api.github.com/repos/${encodeURIComponent(context.owner)}/${encodeURIComponent(context.repository)}${path}`);
      url.searchParams.set("ref", context.branch);
      return fetch(url, {
        headers: { authorization: `Bearer ${token.token}`, accept: "application/vnd.github+json", "user-agent": "artifact-dev-toolkit" },
        redirect: "error",
      });
    });
  }

  const providerRuntime = new RemoteOpenAIAgentsRuntime({ baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret: env.ADT_RUNTIME_AUTH_SECRET,
    wrappingPublicKey: env.ADT_RUNTIME_WRAPPING_PUBLIC_KEY });
  const models = new ProviderModelService({
    listRuntimeModels: (configuration, credential) => providerRuntime.discoverProviderModels(configuration, credential),
    listOpenAIModels: credential => listOpenAIModels(credential, options.providerFetcher),
    validateOpenAIModel: (credential, model) => validateOpenAIModel(credential, model, options.providerFetcher),
    listAnthropicModels: (credential, configuration) => listAnthropicModels(credential, configuration, options.providerFetcher),
    validateAnthropicModel: (credential, model, configuration) => validateAnthropicModel(credential, model, configuration, options.providerFetcher),
  });
  const knowledgeIndex = (database: PostgresWorkflowDatabase, context: RunRepositoryContext, token: RepositoryCredential) =>
    createRuntimeKnowledgeIndex(database, context, token, vaultFor(database, context.repositoryId), env, options.providerFetcher);
  const coordinator = createWorkflowCoordinator({ pool, env, vaultFor, credential, managedCredential, runnerFetcher,
    fileImages: options.files && (authority => options.files!.imagesForRun(authority)), fileService: options.files,
    nativeDataFor: database => createNativeAdtDataAccess(database, {}, credential, (context, token) => knowledgeIndex(database, context, token)),
    onError: options.onError });
  async function assertAdvisorTarget(database: PostgresWorkflowDatabase, repositoryId: number,
    target: import("../adt-runtime/src/conversation-contract.ts").ConversationTarget) {
    const { settings } = await readAdvisorSettings(database, repositoryId);
    if (target.kind !== "workflow" || target.id !== selectedAdvisorWorkflowId(settings)) throw new Error("advisor_selection_changed");
  }

  async function store(command: RuntimeControlCommand, requestId?: string) {
    if(command.operation==="broker.claim"){
      if(Math.abs(Date.now()-command.timestamp)>AUTH_WINDOW_MS)return false;
      return recordManagementNonce(pool,`broker:${command.nonce}`,command.timestamp);
    }
    if (command.operation === "runner.release" || command.operation === "runner") {
      const started = Date.now(), clientRequestId = `adt-${crypto.randomUUID()}`;
      const method = command.operation === "runner" ? command.method : "capabilities";
      const observe = (stage: string, outcome: string, reason?: string) => {
        console.info(JSON.stringify({ event: "runtime_runner_operation", operation: command.operation, method, stage,
          outcome, transport: runnerTransport, reason, requestId, clientRequestId, elapsedMs: Date.now() - started }));
      };
      try {
        const runner = getCodexRunnerClient(env, runnerFetcher, clientRequestId);
        const result = command.operation === "runner.release" ? await runner.capabilities()
          : await Reflect.apply(runner[command.method], runner, command.arguments);
        observe("response", "ok");
        return command.operation === "runner.release" ? result : { ok: true, result };
      } catch (error) {
        if (!(error instanceof CodexRunnerError)) {
          observe("dispatch", "unexpected_failure");
          throw error;
        }
        const stage = error.category === "configuration_missing" ? "configuration"
          : error.transport ? "connection" : error.category === "runner_unauthorized" || error.category === "access_denied" ? "authentication"
          : error.category === "runner_update_required" ? "compatibility" : "response";
        observe(stage, error.category, error.transport ?? error.details.failureCause ?? error.runnerCode);
        if (command.operation === "runner.release") throw error;
        return { ok: false, failure: { category: error.category, transport: error.transport,
          runnerCode: error.runnerCode, details: error.details } };
      }
    }
    const storage = new D1WorkflowRunStorage(db, undefined, command.repositoryId);
    const approvals = new WorkflowInteractions(db);
    const permissions = permissionsFor(command.repositoryId);
    const journal = new AgentJournal(db, undefined, {}, permissions);
    const vault = vaultFor(db, command.repositoryId);
    if ("scope" in command && command.scope.repositoryId !== command.repositoryId) throw new Error("permission_denied");
    switch (command.operation) {
      case "conversations.prepare": {
        const prepared = await new ConversationStore(db, command.scope).prepare(command.submission);
        if (prepared.replay) return prepared.replay;
        if (command.advisorShortcut && prepared.create && !command.submission.fork)
          await assertAdvisorTarget(db, command.repositoryId, command.submission.target);
        if (!prepared.historical) return null;
        if (!command.historicalContext) throw new Error("conversation_runtime_unavailable");
        return { historicalGitReferences: historicalGitReferences(prepared.historical.references) };
      }
      case "conversations.list":
        return new ConversationStore(db, command.scope, command.actorId).list(command.query, command.target, command.before, command.filters);
      case "conversations.detail":
        return new ConversationStore(db, command.scope, command.actorId).detail(command.id, command.before, command.focus, command.section);
      case "conversations.rename":
        return new ConversationStore(db, command.scope, command.actorId).rename(command.id, command.title);
      case "conversations.organise":
        return new ConversationStore(db, command.scope, command.actorId).preferences(command.id, command.preferences);
      case "conversations.delete":
        return new ConversationStore(db, command.scope, command.actorId).delete(command.id);
      case "conversations.references": {
        if (command.kind === "writing") {
          const rows = await new WritingBlockStore(db, command.scope, command.actorId).search(command.query);
          return rows.map(row => ({ label: row.title, reference: { kind: "writing", id: row.id, revision: row.revision } }));
        }
        return new ConversationStore(db, command.scope, command.actorId).referenceOptions(command.query, command.kind);
      }
      case "conversations.branch":
        return new ConversationStore(db, command.scope, command.actorId).branch(command.id, command.fork);
      case "writing.detail":
        return new WritingBlockStore(db, command.scope, command.actorId).detail(command.id, command.revision, command.before);
      case "writing.change":
        return new WritingBlockStore(db, command.scope, command.actorId).change(command.id, command.change);
      case "writing.prepare":
        return new WritingBlockStore(db, command.scope, command.actorId).prepare(command.id, command.proposal);
      case "notifications": {
        const notifications = new ExecutionNotifications(db, command.scope, command.actor, await permissions.has(command.actor.githubId, "approver").catch(() => false));
        if (command.update) await notifications.update(command.update);
        return notifications.list(command.before);
      }
      case "vault": {
        // The allowlist is defined in the wire schema. Vault methods also check object identity and repository ownership.
        const method = vault[command.method] as (...parameters: unknown[]) => Promise<unknown>;
        return await Reflect.apply(method, vault, command.arguments) ?? null;
      }
      case "provider":
        return manageProviderConnection(command.request, vault, models, () => createWorkflowAdapterRegistry(options.providerFetcher));
      case "mcp.discover": {
        const definition = mcpServerDefinitionSchema.parse(command.definition);
        let credential: string | undefined;
        if (definition.authentication.mode === "bearer") {
          const ref = definition.authentication.credentialSecretRef;
          const binding = await vault.currentMcpServerCredentialBinding(command.repositoryId, definition.id, definition.endpointUrl, ref);
          credential = await vault.resolveMcpServerCredential(command.repositoryId, binding, ref);
        }
        const result = await providerRuntime.discoverMcp({ url: definition.endpointUrl, transport: "streamable-http" }, credential);
        if (credential && JSON.stringify(result).includes(JSON.stringify(credential).slice(1,-1))) throw new Error("malformed_response");
        return result;
      }
      case "security.test": {
        const definition = securityProfileDefinitionSchema.parse(command.definition);
        const binding = await vault.currentSecurityProfileCredentialBinding(command.repositoryId, definition.id, definition.endpointUrl);
        const credential = await vault.resolveSecurityProfileCredential(command.repositoryId, binding.bindingId, definition.endpointUrl);
        try { return { ok: true, result: await providerRuntime.testSecurityProfile(definition, credential) }; }
        catch (error) {
          if (error instanceof RemoteRuntimeFailure) return { ok: false, failure: providerDiagnosticFailure(error) };
          throw error;
        }
      }
      case "policy": {
        const authority=new D1McpPolicyAuthority(db),[first,second,third,fourth]=command.arguments;
        const repositoryId=command.repositoryId;
        switch(command.method){
          case "head":return await authority.head(repositoryId,String(first))??null;
          case "attestation":{
            const record=await authority.attestation(String(first));
            return record?.repository_id===repositoryId?record:null;
          }
          case "inspect":return authority.inspect(repositoryId,mcpServerDefinitionSchema.parse(first),vault);
          case "verify":return authority.verify(repositoryId,mcpServerDefinitionSchema.parse(first),vault);
          case "verifyFrozen":return authority.verifyFrozen(repositoryId,first as Parameters<typeof authority.verifyFrozen>[1],second as Awaited<ReturnType<typeof authority.verify>>);
          case "begin":
            if (!command.actorId) throw new Error("permission_denied");
            if (!command.requiresPolicy && third !== true) return authority.begin(repositoryId, String(first), second as PolicyHead | undefined);
            await permissions.initialize();
            return db.transaction(async tx => {
              if (!await permissions.has(command.actorId, "policy_admin", tx)) throw new Error("permission_denied");
              return new D1McpPolicyAuthority(tx).begin(repositoryId, String(first), second as PolicyHead | undefined, third === true);
            });
          case "settle":return authority.settle(repositoryId,String(first),String(second),third as PolicyHead|undefined,fourth===true);
          case "publish":
            if (!command.actorId) throw new Error("permission_denied");
            await permissions.initialize();
            return db.transaction(async tx => {
              const policy = new D1McpPolicyAuthority(tx);
              return policy.publish(repositoryId, mcpServerDefinitionSchema.parse(first), vaultFor(tx, repositoryId),
                { actor: String(second), administrator: await permissions.has(command.actorId, "policy_admin", tx), authority: policy }, String(third));
            });
        }
        break;
      }
      case "work-iq": {
        const state=new WorkIqOAuthStateStore(db,command.repositoryId),[first,second]=command.arguments;
        switch(command.method){
          case "begin":return (await beginWorkIqOAuth(first as Parameters<typeof beginWorkIqOAuth>[0],state,vault)).href;
          case "lookup":return {connectionKey:(await state.lookup(String(first),String(second))).connection_key};
          case "discard":await state.discard(String(first),String(second),vault);return null;
          case "checkConfiguration":await assertWorkIqConfigurationMutable(String(first),vault);return null;
          case "updateClientSecret":
          case "disconnect": {
            const ref=z.string().min(1).max(48).parse(first);
            const current=await vault.resolveWithRevision(ref);
            const bundle=parseWorkIqPrivateBundle(current.value);
            const value=command.method==="disconnect"?createWorkIqPrivateBundle(bundle.clientSecret):
              serializeWorkIqPrivateBundle({...bundle,clientSecret:z.string().trim().min(1).max(8192).parse(second)});
            if(!await vault.replaceIfRevision(ref,current.revision,value))throw new Error("connection_revision_conflict");
            return null;
          }
          case "complete":await completeWorkIqOAuth(first as Parameters<typeof completeWorkIqOAuth>[0],state,vault);return null;
        }
        break;
      }
      case "proposals": {
        if (command.scope.repositoryId !== command.repositoryId) throw Error("permission_denied");
        const request = command.request;
        const proposals = new WorkflowProposals(db, command.scope);
        switch (request.action) {
          case "list": return proposals.list(request.query, request.state, request.kind);
          case "get": return proposals.detail(request.id);
          case "attempt": return proposals.attempt(request.id, request.requestId);
          case "verification-record": return proposals.verificationRecord(request.id, request.recordId);
          case "verification-owner": return proposals.verificationOwner(request.recordId);
          case "verification-history": return proposals.verificationHistory(request.id, request.offset);
          case "revision": return proposals.revision(request.id, request.revision);
          case "claim-artifact":
          case "claim-definition": return proposals.claimArtifact(request.id, request.revision, request.requestId, command.actorId,
            request.action === "claim-artifact" ? "artifact" : "definition");
          case "reconcile-artifact": return proposals.reconcileArtifact(request.id, request.revision, request.artifact);
          case "reconcile-definition": return proposals.reconcileDefinition(request.id, request.revision, request.observation, command.actorId);
          case "renew-baseline": return proposals.renewBaseline(request.id, request.revision, request.observedRevision, command.actorId);
          case "verification-draft": return proposals.verificationDraft(request.id, request.verificationId);
          case "accept-verification": return proposals.acceptVerification(request.id, request.verificationId, request.evidence, command.actorId);
          case "finish-artifact": return proposals.finishArtifact(request.id, request.requestId, command.actorId, request.state, request.publication, request.failure);
          case "verify": return proposals.verify(request.id, request.recordId, request.requestId,
            request.implementationRevision, request.results, request.evidence, command.actorId, request.proposalRevision);
          default: return proposals.update(request.id, request.revision, request.action, command.actorId,
            request.action === "edit" ? request.document : undefined);
        }
      }
      case "knowledge.search":
      case "knowledge.index": {
        if (command.scope.repositoryId !== command.repositoryId) throw Error("permission_denied");
        const canMaintain = command.operation === "knowledge.index" && await permissions.has(command.actorId, "knowledge_maintainer")
          .catch(error => { if (command.action !== "status") throw error; return false; });
        if (command.operation === "knowledge.index" && command.action !== "status" && !canMaintain) throw Error("permission_denied");
        const index = knowledgeIndex(db, command.scope, await credential(command.scope));
        return command.operation === "knowledge.search" ? index.search(command.query, true) : { ...await index.manage(command.action), canMaintain };
      }
      case "knowledge.settings": {
        const { repositoryId } = command;
        const canMaintain = await permissions.has(command.actorId, "knowledge_maintainer").catch(error => {
          if (command.change) throw error;
          return false;
        });
        const settings = await readKnowledgeSettings(db, repositoryId, env);
        if (!command.change) return { ...settings, canMaintain };
        if (!canMaintain) throw new Error("permission_denied");
        const { input, revision } = command.change;
        if (settings.revision !== revision) throw new Error("knowledge_settings_conflict");
        if (input.enabled && input.settings) {
          try {
            const embedder = await resolveKnowledgeEmbedder(command.scope, await credential(command.scope), vault, env,
              input.settings, options.providerFetcher);
            await embedder.embed(["Knowledge index configuration check"]);
          } catch { throw new Error("embedding_settings_invalid"); }
        }
        const saved = await saveKnowledgeSettings(db, repositoryId, input, revision, command.actorId,
          tx => permissions.has(command.actorId, "knowledge_maintainer", tx));
        return { ...saved, canMaintain };
      }
      case "permissions.check":
        return permissions.has(command.actorId, command.role);
      case "permissions":
        return command.change ? permissions.edit(command.actorId, command.change) : permissions.inspect(command.actorId);
      case "knowledge": {
        if(command.scope.repositoryId!==command.repositoryId)throw Error("permission_denied");
        const knowledge=new KnowledgeProposalStore(db,command.scope,command.actor);
        const [id,revision,token]=command.arguments;
        switch(command.method){
          case "list":return knowledge.list();
          case "get":return knowledge.get(String(id));
          case "save":return knowledge.save(id as Parameters<typeof knowledge.save>[0]);
          case "review":return knowledge.review(String(id),Number(revision));
          case "discard":return knowledge.discard(String(id),Number(revision));
          case "claim":return knowledge.claimPublication(String(id),Number(revision),String(token));
          case "finish":return knowledge.finishPublication(String(id),revision as Parameters<typeof knowledge.finishPublication>[1]);
        }
        break;
      }
      case "runs.diagnose": {
        if(command.scope.repositoryId!==command.repositoryId)throw Error("permission_denied");
        const probe = async (read: () => Promise<unknown>, storage = false) => {
          const started = Date.now();
          try {
            await read();
            return { status: "available", elapsedMs: Date.now() - started };
          } catch (error) {
            const transport = classifyTransportException(error).reason;
            const cause = storage ? postgresFailureCause(error) ?? (transport === "timeout" ? "postgres_timeout" :
              ["dns_failure", "tls_failure", "connection_refused", "network_connection_lost"].includes(transport)
                ? "postgres_connection_failed" : "postgres_query_failed") :
              isRepositoryBrokerError(error) ? error.causeCode : "broker_dispatch_failed";
            return { status: "unavailable", elapsedMs: Date.now() - started,
              ...(storage ? { result: "storage_query_unavailable" } : {}),
              ...(command.includeFailureCauses ? { cause } : {}) };
          }
        };
        const [postgres, checkpoints, broker] = await Promise.all([
          probe(() => pool.query("SELECT 1"), true),
          probe(() => pool.query(`SELECT 1 FROM langgraph_checkpoints AS checkpoint
            JOIN workflow_runs AS run ON run.id = checkpoint.run_id WHERE run.repository_id = $1 LIMIT 1`,
            [command.repositoryId]), true),
          probe(() => requestRepositoryCredential(service, { purpose: "artifacts", context: command.scope }, 4_000)),
        ]);
        // The Worker verifies history through the ordinary runs.list response.
        return { postgres, checkpoints, workflow: { status: "not_verified" }, broker };
      }
      case "runs.health": {
        if(command.scope.repositoryId!==command.repositoryId)throw Error("permission_denied");
        const check=await pool.query("SELECT to_regclass('langgraph_checkpoints') AS checkpoint, to_regclass('workflow_runs') AS workflow");
        const broker=await credential(command.scope).then(()=>true,()=>false);
        return {checkpoint:Boolean(check.rows[0]?.checkpoint),workflow:Boolean(check.rows[0]?.workflow),broker};
      }
      case "runs.list": {
        const pendingCleanup=command.pendingCleanupActorId!==undefined;
        if(pendingCleanup&&!await permissions.has(command.pendingCleanupActorId,"operator"))throw new Error("permission_denied");
        return storage.listRuns(command.limit,pendingCleanup);
      }
      case "runs.find": {
        const detail = await storage.findRunByIdempotencyKey(command.key);
        if (!detail) return null;
        const files = await runFileInputs(db, detail.run.id);
        return files.length ? { ...detail, files } : detail;
      }
      case "runs.stream":
      case "runs.interaction":
      case "runs.content":
      case "runs.outputs":
      case "runs.activity":
      case "runs.display": {
        const row = await db.prepare("SELECT repository_context_json FROM workflow_runs WHERE id=? AND repository_id=?")
          .bind(command.runId, command.repositoryId).first<{ repository_context_json: string }>();
        if (!row || !sameRepositoryContext(repositoryContextSchema.parse(JSON.parse(row.repository_context_json)), command.scope))
          throw new Error("run_not_found");
        if (command.operation === "runs.stream") return new ResponseStreams(db).read(command.runId, command.after);
        if (command.operation === "runs.activity") return workflowRunActivity(db, command.runId, command.before);
        const content = new WorkflowRunContent(db);
        if (command.operation === "runs.content") return content.page(command.runId, command.before);
        if (command.operation === "runs.outputs") return content.outputs(command.runId);
        if (command.operation === "runs.display") return content.display(command.runId, command.activationId);
        const { requestId, submission } = command;
        if (!submission) return approvals.read(command.runId, requestId);
        const accepted = await approvals.respond(command.runId, requestId, submission.actor, submission.response);
        if (!accepted.consumedAt) await coordinator.wake(command.runId);
        return accepted;
      }
      case "runs.launch": {
        const run = command.snapshot as unknown as WorkflowRun;
        const context = repositoryContextSchema.parse(run.repositoryContext);
        if (context.repositoryId !== command.repositoryId || !/^[a-f0-9-]{36}$/.test(run.id) ||
          run.workflowGeneration !== 1 || run.status !== "queued" || isLegacyRunReadOnly(run)) throw new Error("invalid_run_snapshot");
        if (Object.values(run.agentSnapshots).some(agent=>agent.team||agent.planning) &&
          command.teamVersion !== TEAM_EXECUTION_VERSION) throw new Error("agent_team_runtime_unavailable");
        const localModels = [...new Set(Object.values(run.connectionSnapshots).filter(connection =>
          connection.adapter === "ollama-browser").map(connection => connection.defaultModel!))].sort();
        if (localModels.length) {
          const binding = browserOllamaBinding.safeParse(run.browserOllama).data;
          if (command.browserOllamaVersion !== 1 || !binding || binding.actorId !== command.initiatorId ||
              binding.repositoryId !== command.repositoryId) throw new Error("ollama_browser_required");
          await admitOllamaRelay(env, { binding, runId: run.id }, localModels);
        } else if (run.browserOllama !== undefined) throw new Error("invalid_run_snapshot");
        assertFrozenAgentTeam(run);
        if (run.executionOverrides !== undefined) throw new Error("invalid_run_snapshot");
        if (run.skillSnapshot && command.skillVersion !== SKILL_EXECUTION_VERSION) throw new Error("skill_runtime_unavailable");
        if (requiresCodexIntegration(run,[...(command.files??[]),...(command.conversation?.files??[])]) &&
            command.codexIntegrationVersion!==CODEX_INTEGRATION_VERSION) throw new Error("codex_integration_unavailable");
        assertRunSkills(run, command.conversation?.target.kind === "agent");
        if (command.conversation && !sameSkillSelections(run.skillSnapshot?.selections, skillSelections(command.conversation.settings)))
          throw new Error("skill_configuration");
        assertWorkflowPolicyCommissioned(run);
        assertRunExecutionPolicy(run);
        if (run.executionPlan && "planVersion" in run.executionPlan && usesDeterministicConditions(run.executionPlan)) {
          if (command.conditionVersion !== EVALUATOR_VERSION) throw new Error("workflow_condition_runtime_unavailable");
          assertInteractivePlanTopology(genericWorkflowExecutionPlanSchema.parse(run.executionPlan));
        }
        if (run.executionPlan && "planVersion" in run.executionPlan && usesInteractiveBlocks(run.executionPlan)) {
          if (command.interactionVersion !== WORKFLOW_INTERACTION_VERSION) throw new Error("invalid_run_snapshot");
          assertInteractivePlanTopology(genericWorkflowExecutionPlanSchema.parse(run.executionPlan));
        }
        if (run.executionPlan && "planVersion" in run.executionPlan && (usesAdvisorBlocks(run.executionPlan) || run.semanticWorkflowSnapshot?.knowledgeQuery)) {
          if (command.advisorVersion !== ADVISOR_WORKFLOW_VERSION) throw new Error("advisor_runtime_unavailable");
          assertInteractivePlanTopology(genericWorkflowExecutionPlanSchema.parse(run.executionPlan));
        }
        const managed = Object.entries(run.managedCodeRepositoryContexts ?? {});
        const authorities = command.publicationAuthorities ?? {};
        if (managed.length !== Object.keys(authorities).length || managed.some(([agentId, value]) =>
          !managedContextSchema.safeParse(value).success || !Object.hasOwn(authorities, agentId))) throw new Error("invalid_run_snapshot");
        const submission = command.conversation;
        if (command.advisorShortcut && !submission) throw new Error("invalid_run_snapshot");
        if (command.files?.length && (submission || command.writing || command.implementation || command.verification || !command.initiatorId))
          throw new Error("invalid_run_snapshot");
        const writing = command.writing;
        const implementation = command.implementation;
        const verification = command.verification;
        if (implementation && (submission || writing || !command.initiatorId ||
            run.clientIdempotencyKey !== `improvement:${implementation.proposalId.slice(0,32)}:${implementation.requestId}`) ||
            !implementation && run.clientIdempotencyKey?.startsWith("improvement:")) throw Error("proposal_conflict");
        if (verification) {
          if (submission || writing || implementation || !command.initiatorId ||
              run.clientIdempotencyKey !== verificationRunKey(verification.proposalId, verification.id)) throw Error("proposal_conflict");
          assertVerificationWorkflow(run);
        } else if (run.clientIdempotencyKey?.startsWith("improvement-verification:")) throw Error("proposal_conflict");
        if (writing && (submission || !command.initiatorId || run.clientIdempotencyKey !== writingRunKey(writing.id, writing.proposal.requestId)) ||
            !writing && run.clientIdempotencyKey?.startsWith("writing:"))
          throw new Error("invalid_run_snapshot");
        const forTarget = (target: import("../adt-runtime/src/conversation-contract.ts").ConversationTarget) => {
          const plan = run.executionPlan;
          const entry = plan && "planVersion" in plan ? plan.nodes[0] : undefined;
          return target.kind === "workflow" ? run.workflowId === target.id
            : entry?.blockType === "agent" && entry.config.agentId === target.id && plan?.nodes.length === 1;
        };
        const conversations = new ConversationStore(db, context, command.initiatorId);
        const resolveSelections = async (store: ConversationStore, prepared: Awaited<ReturnType<ConversationStore["prepare"]>>,
          database: PostgresWorkflowDatabase) => {
          if (prepared.historical && !command.historicalGitReferences) throw new Error("conversation_runtime_unavailable");
          const blocks = new WritingBlockStore(database, context, command.initiatorId ?? 0);
          const preserved = await admitHistoricalReferences(prepared.historical?.references ?? [], command.historicalGitReferences ?? [], store, blocks);
          const added = await admitReferences(submission?.references ?? [], command.gitReferences ?? [], store, blocks);
          return { references: [...preserved, ...added], exactTurnIds: prepared.exactTurnIds ?? submission!.exactTurnIds,
            historicalContextIncomplete: prepared.historical?.incomplete };
        };
        let selectionDigest: string | undefined;
        let fileDigest: string | undefined;
        const confirmFileCapabilities = async (frozen: Awaited<ReturnType<typeof freezeFileInputs>>) => {
          if (frozen.requiresAcknowledgement && !(submission?.fileContextAcknowledged || command.fileContextAcknowledged))
            throw new Error("file_context_acknowledgement_required");
          if (!frozen.visionChecks?.length) return;
          const resolve = createWorkflowExecutionConnectionResolver(env, vault);
          try {
            const examined = new Set<string>();
            for (const { connection, model } of frozen.visionChecks) {
              const key = `${connection.key}:${model}`;
              if (examined.has(key)) continue;
              examined.add(key);
              const live = await resolve(connection.key, connection);
              if (!live.enabled || live.adapter !== "ollama-chat" ||
                !await ollamaVisionAvailable(connection.providerConfiguration, live.credential, model,
                  { fetcher: options.providerFetcher })) throw new Error();
            }
          } catch { throw new Error("file_image_target_unsupported"); }
        };
        let assembled: ReturnType<ReturnType<typeof planConversationContext>["assemble"]> | undefined;
        if (submission) {
          if (!forTarget(submission.target) || run.initialInput !== submission.message || run.clientIdempotencyKey !== conversationRunKey(submission) || run.advisorContext) {
            throw new Error("invalid_run_snapshot");
          }
          const prepared = await conversations.prepare(submission);
          if (prepared.replay) return prepared.replay;
          if (command.advisorShortcut && prepared.create && !submission.fork) {
            await assertAdvisorTarget(db, command.repositoryId, submission.target);
            assertWorkflowPolicyCommissioned(run, true);
          }
          if (submission.settings?.length) {
            const resolve = createWorkflowExecutionConnectionResolver(env, vault);
            run.executionOverrides = await validateConversationExecution(run, submission.settings, submission.target.kind === "agent", async (snapshot, model) => {
              const live = await resolve(snapshot.key, snapshot);
              if (!live.enabled || live.adapter !== snapshot.adapter) throw new Error("connection_unavailable");
              await models.validateForPolicy(requireProviderConnectionType(snapshot.adapter), live.credential, model, snapshot.providerConfiguration);
            });
          }
          const selections = await resolveSelections(conversations, prepared, db);
          selectionDigest = agentDigest(selections);
          const frozen = await freezeFileInputs(db, run, submission.files ?? [], prepared.historical?.files ?? [], submission.target.kind === "agent");
          if (!submission.message.trim() && !frozen.files.length) throw new Error("file_selection_unavailable");
          await confirmFileCapabilities(frozen);
          fileDigest = agentDigest(frozen);
          const history = await conversations.history(prepared.historyId, prepared.head, selections.exactTurnIds);
          const contextPlan = planConversationContext({ ...history, ...selections, turnId: submission.turnId, message: submission.message.trim() ? submission.message : "Use the attached files.",
            settings: conversationContextSettings(env) });
          const summary = prepared.head?.conversation_id === submission.conversationId
            ? await summarizeConversation(db, run, submission, contextPlan.providerInput, contextPlan.summaryLimit, vault, env, options.providerFetcher)
            : undefined;
          assembled = contextPlan.assemble(summary);
          run.initialInput = assembled.initialInput;
        } else if (run.clientIdempotencyKey?.startsWith(CONVERSATION_RUN_KEY_PREFIX)) {
          throw new Error("workflow_idempotency_conflict");
        }
        if (command.files?.length) {
          const frozen = await freezeFileInputs(db, run, command.files, [], false);
          await confirmFileCapabilities(frozen);
          fileDigest = agentDigest(frozen);
        }
        const query = run.semanticWorkflowSnapshot?.knowledgeQuery;
        const frozenKnowledge = query && await freezeKnowledgeContext(async () => {
          const index = knowledgeIndex(db, context, await credential(context));
          return index.search({ query, limit: 4 });
        });
        return db.transaction(async database => {
          const scoped = new D1WorkflowRunStorage(database, undefined, command.repositoryId);
          const conversationStore = new ConversationStore(database, context, command.initiatorId);
          const writingStore = writing ? new WritingBlockStore(database, context, command.initiatorId!) : undefined;
          const proposal = writing && await writingStore!.prepare(writing.id, writing.proposal);
          if (proposal && "replay" in proposal) return { runId: proposal.replay };
          if (proposal && (!forTarget(proposal.target) || run.initialInput !== proposal.initialInput || run.advisorContext))
            throw new Error("invalid_run_snapshot");
          const prepared = submission && await conversationStore.prepare(submission);
          if (prepared?.replay) return prepared.replay;
          if (prepared && submission) {
            if (command.advisorShortcut && prepared.create && !submission.fork)
              await assertAdvisorTarget(database, command.repositoryId, submission.target);
            const current = await resolveSelections(conversationStore, prepared, database);
            if (agentDigest(current) !== selectionDigest) throw new Error("conversation_reference_unavailable");
          }
          const frozenFiles = await freezeFileInputs(database, run, submission?.files ?? command.files ?? [],
            prepared && prepared.historical?.files || [], submission?.target.kind === "agent", true);
          if (fileDigest && agentDigest(frozenFiles) !== fileDigest) throw new Error("file_selection_unavailable");
          const saved = await scoped.createRun(run);
          if (!submission && saved.run.id !== run.id) {
            const originalFiles = await runFileInputs(database, saved.run.id);
            if (saved.run.browserOllama?.id !== run.browserOllama?.id || !sameSkillSelections(saved.run.skillSnapshot?.selections, run.skillSnapshot?.selections)) throw new Error("workflow_idempotency_conflict");
            if (agentDigest(originalFiles.map(fileSelectionReceipt)) !== agentDigest(command.files ?? []))
              throw new Error("workflow_idempotency_conflict");
          }
          if (!sameRepositoryContext(saved.run.repositoryContext, context) || saved.run.workflowId !== run.workflowId ||
              !verification && saved.run.initialInput !== run.initialInput || Boolean(saved.run.advisorContext) !== Boolean(run.advisorContext) ||
              saved.run.executionPolicy !== run.executionPolicy || submission && saved.run.id !== run.id) {
            throw new Error("workflow_idempotency_conflict");
          }
          if (saved.run.id === run.id) {
            if (frozenKnowledge) await database.prepare("INSERT INTO workflow_run_knowledge_context(run_id,context) VALUES (?,?::jsonb)")
              .bind(run.id, JSON.stringify(frozenKnowledge)).run();
            if (command.initiatorId || run.executionOverrides)
              await database.prepare("UPDATE workflow_runs SET initiator_id=?,execution_overrides=? WHERE id=?")
                .bind(command.initiatorId ?? null, run.executionOverrides ? JSON.stringify(run.executionOverrides) : null, run.id).run();
            for (const [agentId] of managed) {
              await database.prepare("INSERT INTO managed_repository_authorities(run_id,agent_id,authority) VALUES(?,?,?) ON CONFLICT DO NOTHING")
                .bind(run.id, agentId, authorities[agentId]).run();
            }
          }
          if (implementation) {
            await new WorkflowProposals(database, context).linkImplementation(implementation.proposalId, implementation.revision,
              implementation.requestId, saved.run, command.initiatorId!, implementation.lineage, implementation.inputDigest);
          }
          if (verification) await new WorkflowProposals(database, context).linkVerification(verification, saved.run, command.initiatorId!);
          if (writing && proposal) {
            if (saved.run.id !== run.id) throw new Error("workflow_idempotency_conflict");
            await writingStore!.attach(writing.id, writing.proposal, saved.run.id, proposal.digest);
            return { runId: run.id };
          }
          if (submission && prepared && assembled) {
            await conversationStore.append(submission, saved.run, prepared,
              { ...assembled.metadata, ...(frozenFiles.files.length ? { files: frozenFiles.files } : {}) });
            await recordFileInputs(database, saved.run, frozenFiles, submission.conversationId);
            return { conversationId: submission.conversationId, turnId: submission.turnId, runId: saved.run.id, replay: false };
          }
          if (saved.run.id === run.id) await recordFileInputs(database, saved.run, frozenFiles);
          return saved;
        });
      }
    }

    if(!("runId" in command))throw Error("invalid_request");
    const detail = await storage.getRun(command.runId);
    if (!detail) {
      if (command.operation === "runs.detail") return null;
      throw new Error("run_not_found");
    }
    const { run } = detail;
    const context = run.repositoryContext;
    if (command.operation === "runs.detail") {
      const conversation = context && await new ConversationStore(db, context).link(run.id);
      const content = run.executionPlan && "planVersion" in run.executionPlan && (usesInteractiveBlocks(run.executionPlan) ||
        run.executionPlan.nodes.some(node => node.blockType === "approval"))
        ? await new WorkflowRunContent(db).page(run.id) : undefined;
      const proposalActions = run.status === "succeeded" ? await workflowProposalActions(db, run.id) : [];
      const knowledgeContext = run.semanticWorkflowSnapshot?.knowledgeQuery ? await workflowKnowledgeContext(db, run.id) : undefined;
      const [files,deliverables] = await Promise.all([runFileInputs(db, run.id),runFileDeliverables(db,run.id)]);
      return { ...detail, ...(deliverables.length ? { deliverables } : {}), ...(files.length ? { files } : {}), ...(knowledgeContext ? { knowledgeContext } : {}), ...(proposalActions.length ? { proposalActions } : {}), ...(conversation ? { conversation } : {}), ...(content ? { content } : {}) };
    }
    if (!context || isLegacyRunReadOnly(run)) throw new Error("legacy_run_read_only");
    assertRunExecutionPolicy(run);
    switch (command.operation) {
      case "runs.action":
      case "knowledge.from-action": {
        if (!sameRepositoryContext(context, command.scope)) throw new Error("workflow_action_not_found");
        const action = await new WorkflowResponseActions(db).require(detail, command.actionId);
        if (command.operation === "runs.action") return { markdown: action.content };
        return new KnowledgeProposalStore(db, context, command.actor).saveFromAction(action.id, knowledgeFromWorkflowAction(run, action));
      }
      case "runs.cancel": {
        const status = await storage.requestCancellation(run.id);
        if (run.browserOllama) await cancelOllamaRelay(env, { binding: run.browserOllama, runId: run.id }).catch(() => undefined);
        await coordinator.wake(run.id);
        return status;
      }
      case "runs.retry": {
        if (run.browserOllama && (command.browserOllama?.id !== run.browserOllama.id ||
          command.browserOllama.repositoryId !== run.browserOllama.repositoryId ||
          command.browserOllama.actorId !== run.browserOllama.actorId)) throw new Error("ollama_browser_required");
        const next = await db.transaction(async database => {
          const scoped = new D1WorkflowRunStorage(database, undefined, command.repositoryId);
          const link = await new ConversationStore(database, context).link(run.id, true);
          if (link && !link.isLatest) throw new Error("conversation_retry_superseded");
          const eligibility = manualRetryEligibility(await scoped.getRun(run.id));
          if (!eligibility.eligible) throw new Error("invalid_retry");
          return scoped.prepareManualRetry(run.id, eligibility.stepId);
        });
        await coordinator.wake(run.id);
        return next;
      }
      case "runs.approval": {
        const result = await approvals.approve(run.id, command.approvalRequestId);
        await coordinator.wake(run.id);
        return result;
      }
      case "runs.inspection": {
        const operator = await permissions.has(command.actorId, "operator");
        return { approval: await approvals.active(run.id) ?? null, tools: await journal.inspect(run.id, operator, command.actor, command.actorId), operator };
      }
      case "runs.codex-delivery": {
        if (!await permissions.has(command.actorId,"operator")) throw new Error("permission_denied");
        const {target}=command;
        const attempt=detail.attempts.find(item=>item.stepId===target.nodeId&&item.iteration===target.iteration&&item.attempt===target.attempt);
        const optionsAtAdmission=attempt&&run.agentSnapshots[attempt.agentId]?.adapterOptions as {collectDeliverables?:boolean}|undefined;
        if(!attempt?.providerTaskId||!attempt.graphActivationId||attempt.outputText===undefined||
          run.connectionSnapshots[attempt.connectionKey]?.adapter!=="codex-runner"||!optionsAtAdmission?.collectDeliverables||
          (["pending","starting","waiting_provider"].includes(attempt.status)&&!["succeeded","failed","cancelled","rejected"].includes(run.status))||
          !["codex_collection_pending","codex_collection_recoverable","codex_collection_lost","codex_collection_failed","codex_collection_complete"].includes(attempt.providerState??""))
          throw new Error("codex_delivery_not_recoverable");
        const files=options.files;
        if(!files)return {status:"deferred"};
        const authority={runId:run.id,nodeId:attempt.stepId,generation:attempt.codexCompletedGeneration??run.workflowGeneration};
        const activation={activationId:attempt.graphActivationId,iteration:attempt.iteration,attempt:attempt.attempt,jobId:attempt.providerTaskId};
        const gateway=new CodexRunnerWorkflowGateway(runnerTransportFromEnvironment(env),options.runnerFetcher);
        const repositoryId=context.repositoryId;
        const registered=await files.registeredCodexDelivery(authority,activation,repositoryId);
        if(registered)return acknowledgeCodexRegistration({gateway,files,authority,activation,repositoryId,registered});
        if(attempt.providerState==="codex_collection_lost")return {status:"lost"};
        try {
          const job=await gateway.get(activation.jobId).catch(error=>{
            if(error instanceof RunnerGatewayError&&error.code==="not_found")return undefined;
            throw error;
          });
          if(job&&(job.state!=="completed"||job.outputText!==attempt.outputText))throw new Error("codex_delivery_not_recoverable");
          const delivery=job?await exactCodexDelivery(gateway,job.jobId):{status:"collection_failed" as const};
          const result=await files.registerCodexDelivery(authority,activation,delivery,context.repositoryId);
          return result.status==="registered"
            ? acknowledgeCodexRegistration({gateway,files,authority,activation,repositoryId,registered:result})
            : result;
        } catch(error) {
          if(error instanceof Error&&error.message==="codex_delivery_not_recoverable")throw error;
          return {status:"deferred"};
        }
      }
      case "runs.tools":
        return operateRuntimeTools({ ...command, run, journal, repository: toolRepository(context),
          policies: new D1McpPolicyAuthority(db), vault, wake: coordinator.wake });
      case "runs.publish": {
        assertPublicationPolicy(run);
        const runner = runnerTransportFromEnvironment(env);
        const attempt=detail.attempts.filter(value=>value.stepId===command.stepId&&value.status==="succeeded").at(-1);
        if(!attempt)throw new Error("managed_codex_result_required");
        const taskId=await managedPublicationTaskId(run.id,command.stepId,attempt.iteration);
        const key=[run.id,command.stepId,taskId];
        const requestDigest=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(
          JSON.stringify([command.title,command.body,command.draft])))).toString("hex");
        const existing=await pool.query<{request_digest:string;result:unknown;failure:string|null}>(
          "SELECT request_digest,result,failure_diagnostics_json::text AS failure FROM manual_workflow_publications WHERE run_id=$1 AND step_id=$2 AND repository_task_id=$3",key);
        if(existing.rows[0]){
          if(existing.rows[0].request_digest!==requestDigest)throw new Error("managed_publication_conflict");
          if(!existing.rows[0].result){
            const failure=parseStoredOperationDiagnostics(existing.rows[0].failure,workflowOperationDiagnosticSchema);
            if(failure?.execution)throw new ManagedPublicationFailure(
              failure.outcome==="failed"?"managed_publication_failed":"provider_publish_ambiguous",failure,failure.execution);
            throw new Error("provider_publish_ambiguous");
          }
          return existing.rows[0].result;
        }
        let claimed=false,stage:"preparation"|"persistence"="preparation";
        try{
        const result=await publishManagedPullRequest({
          ...command, detail, database: db, runner, runnerFetcher, credentialProvider: capability => managedCredential(run, command.stepId, capability),
          beforeDispatch:async()=>{
            const claim=await pool.query(`INSERT INTO manual_workflow_publications (run_id,step_id,repository_task_id,request_digest)
              SELECT id,$2,$3,$4 FROM workflow_runs WHERE id=$1 AND cancel_requested_at IS NULL
              ON CONFLICT DO NOTHING`,[...key,requestDigest]);
            if(claim.rowCount!==1)throw new Error("managed_publication_conflict");
            claimed=true;
          },
          access: { ok: true, owner: context.owner, repo: context.repository, repositoryId: context.repositoryId,
            installationId: context.installationId, githubId: 0, login: "runtime", checkedAt: Date.now(),
            installationCredentialProvider: () => credential(context) },
        });
        stage="persistence";
        await pool.query(`UPDATE manual_workflow_publications SET result=$4
          WHERE run_id=$1 AND step_id=$2 AND repository_task_id=$3`,[...key,JSON.stringify(result)]);
        return result;
        }catch(error){
          const failure=managedPublicationFailure(error,stage);
          if(claimed){
            try{await pool.query(`UPDATE manual_workflow_publications SET failure_diagnostics_json=$4
              WHERE run_id=$1 AND step_id=$2 AND repository_task_id=$3 AND result IS NULL`,[...key,JSON.stringify(failure.diagnostic)]);}
            catch{console.info(JSON.stringify({event:"manual_publication_diagnostic_write_failed",runId:run.id,code:failure.code,
              executionCause:failure.executionEvidence.cause}));}
          }
          throw failure;
        }
      }
    }
  }

  return { store, hasPermission, start: coordinator.start, stop: coordinator.stop };
}
