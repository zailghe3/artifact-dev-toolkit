import { Suspense } from "react";
import Link from "next/link";
import { selectedAdvisorWorkflowId } from "@/adt-runtime/src/operational-settings-contract";
import { KnowledgeSettings } from "@/components/KnowledgeSettings";
import { PermissionSettings } from "@/components/PermissionSettings";
import { AdvisorWorkflowSelector } from "@/components/AdvisorWorkflowSelector";
import { ContentLoading } from "@/components/ContentLoading";
import { PageHeader, buttonStyles } from "@/components/Ui";
import { requireRepositoryAccess } from "@/lib/auth";
import { GitHubDefinitionFailure } from "@/lib/github-definition-response";
import type { RepositoryAccessContext } from "@/lib/repository-authorization";
import { composeVersionedWorkflowV2, validatePublishGitHubPrAuthoringSources, validateWorkflowAgentModels,
  validateWorkflowReferences, workflowAgentReferences } from "@/lib/workflow-definitions";
import { createWorkflowConnectionDefinitionRepository, createWorkflowDefinitionRepository } from "@/lib/workflow-definition-access";
import { assertReadOnlyExecution, assertWorkflowPolicyCommissioned, requiredExecutionPolicy } from "@/lib/workflow-execution-policy";
import { assertUniqueConnectionDescriptors, codexRunnerConnection, listConnectionDescriptors } from "@/lib/workflow-connections";
import { workflowRuntimeCommand } from "@/lib/worker-runtime-service";
import { requireProviderConnectionType } from "@/lib/provider-connection-types";
import { getAdvisorSettingsStore } from "@/lib/workflow-services";

function invalidSavedDefinition(error: unknown) {
  if (error instanceof GitHubDefinitionFailure) {
    return error.executionEvidence.upstreamStatus === undefined &&
      ["response_schema_invalid", "response_json_invalid"].includes(error.executionEvidence.cause);
  }
  return error instanceof Error && (error.name === "ZodError" || [
    "connection_identity_collision", "duplicate_connection_definition", "invalid_connection_definition_identity",
    "reserved_connection_key", "unsupported_connection_repository_entry",
  ].includes(error.message));
}

async function readAdvisorConfiguration(access: RepositoryAccessContext, workflowId: string,
  versions: Awaited<ReturnType<ReturnType<typeof createWorkflowDefinitionRepository>["listWorkflows"]>>) {
  const repository = createWorkflowDefinitionRepository(access);
  const versioned = versions.find(value => value.definition.id === workflowId);
  if (!versioned) return { state: "missing" as const };
  const definition = versioned.definition;

  let composed;
  try {
    composed = composeVersionedWorkflowV2(versioned, versions);
  } catch {
    return { state: "invalid" as const, definition, message: "Review the Workflow graph and its reusable Workflow references." };
  }

  let agents, connections, credentials;
  try {
    const [savedAgents, savedConnections] = await Promise.all([
      repository.listAgents(),
      createWorkflowConnectionDefinitionRepository(access).listConnections(),
    ]);
    agents = new Map(savedAgents.map(({ definition }) => [definition.id, definition]));
    credentials = new Map(savedConnections.flatMap(({ definition }) =>
      definition.credential ? [[definition.id, definition.credential.secretRef] as const] : []));
    connections = assertUniqueConnectionDescriptors([
      ...listConnectionDescriptors(),
      ...savedConnections.map(({ definition }) => {
        const type = requireProviderConnectionType(definition.runtime);
        return { key: definition.id, name: definition.name, adapter: type.id, defaultModel: definition.model,
          capabilities: type.capabilities, enabled: true };
      }),
    ]);
  } catch (error) {
    if (invalidSavedDefinition(error)) return { state: "invalid" as const, definition,
      message: "Review the saved Agent and Connection definitions." };
    return { state: "unavailable" as const, definition };
  }
  const linkedAgents = [...new Set(workflowAgentReferences(composed.workflow))].map(id => {
    const agent = agents.get(id);
    const connection = connections.find(value => value.key === agent?.connectionKey);
    return { id, agent, connection };
  });
  const advisorAgents = linkedAgents.flatMap(({ agent }) => agent ? [agent] : []);
  const policySources = { workflowId: definition.id, semanticWorkflowSnapshot: definition,
    compositionSnapshot: composed.composition, agentSnapshots: Object.fromEntries(advisorAgents.map(agent => [agent.id, agent])) };
  const inheritedPolicy = requiredExecutionPolicy(policySources);
  const resolved = { definition, linkedAgents, effectivePolicy: inheritedPolicy ?? definition.executionPolicy };
  if (linkedAgents.some(({ agent, connection }) => !agent || !connection)) {
    return { ...resolved, state: "invalid" as const,
      message: "Configure the missing Agents or Connections before starting a new Advisor run." };
  }

  try {
    assertWorkflowPolicyCommissioned(policySources, true);
  } catch {
    return { ...resolved, state: "invalid" as const,
      message: "Set an explicit execution policy in the Workflow editor before starting an Advisor run." };
  }
  const readOnly = inheritedPolicy === "read-only";
  const usesRunner = linkedAgents.some(({ connection }) => connection?.key === codexRunnerConnection.key);
  if (linkedAgents.some(({ connection }) => connection && !connection.enabled &&
    (connection.key !== codexRunnerConnection.key || readOnly))) {
    return { ...resolved, state: "disabled" as const,
      message: "Choose a Connection that is enabled and supported by the Workflow execution policy." };
  }

  try {
    const structuralConnections = connections.map(connection => connection.key === codexRunnerConnection.key
      ? { ...connection, enabled: true } : connection);
    const plan = await validateWorkflowReferences(composed.workflow, advisorAgents,
      new Set(structuralConnections.filter(connection => connection.enabled).map(connection => connection.key)));
    validatePublishGitHubPrAuthoringSources(composed.workflow, advisorAgents, structuralConnections);
    if (readOnly) assertReadOnlyExecution(plan, advisorAgents, structuralConnections);
    validateWorkflowAgentModels(plan, advisorAgents, structuralConnections, readOnly);
  } catch {
    return { ...resolved, state: "invalid" as const,
      message: "Review the Workflow execution policy, Agent options and Connection capabilities." };
  }
  const refs = [...new Set(linkedAgents.flatMap(({ connection }) => {
    const ref = connection && credentials.get(connection.key);
    return ref ? [ref] : [];
  }))];
  // A Settings read checks only repository-scoped credential presence for the referenced Connections.
  const checks = await Promise.allSettled(refs.slice(0, 8).map(ref => workflowRuntimeCommand<unknown>({
    operation: "vault", method: "hasCredential", repositoryId: access.repositoryId, arguments: [ref],
  })));
  if (checks.some(check => check.status === "fulfilled" && check.value === false)) {
    return { ...resolved, state: "disabled" as const, message: "Configure the missing credential in Connections." };
  }
  if (checks.length !== refs.length || checks.some(check => check.status === "rejected" || check.value !== true)) {
    return { ...resolved, state: "unavailable" as const,
      message: "Credential configuration could not be verified here. Review the linked Connections." };
  }
  if (usesRunner) return { ...resolved, state: "unavailable" as const,
    message: "The saved configuration is valid. Check the Runner Connection for current availability." };
  return { ...resolved, state: "available" as const,
    message: "The saved Workflow and its dependencies pass configuration checks. Check Connections for live provider readiness." };
}

async function AdvisorConfiguration({ access }: { access: RepositoryAccessContext }) {
  const [record, workflows] = await Promise.allSettled([
    getAdvisorSettingsStore(access.repositoryId).then(store => store.read()),
    createWorkflowDefinitionRepository(access).listWorkflows(),
  ]);
  if (record.status === "rejected") return <p role="alert" className="mt-4 text-sm">
    Advisor settings could not be loaded. Check Runtime readiness in <Link className="underline" href="/diagnostics">Diagnostics</Link> and reload Settings.
  </p>;
  const workflowId = selectedAdvisorWorkflowId(record.value.settings);
  const workflowPath = `/workflows/definitions/${workflowId}`;
  const result = workflows.status === "fulfilled" ? await readAdvisorConfiguration(access, workflowId, workflows.value)
    : invalidSavedDefinition(workflows.reason)
      ? { state: "invalid" as const, message: "A saved Workflow definition is invalid. Review it in Workflow definitions." }
      : { state: "unavailable" as const };
  const definition = "definition" in result ? result.definition : undefined;
  const status = {
    available: "Configured and structurally valid",
    disabled: "Configured dependency unavailable",
    missing: "Configuration missing",
    invalid: "Invalid configuration",
    unavailable: "Configuration evidence unavailable",
  }[result.state];

  return <div className="mt-4 space-y-4">
    {workflows.status === "fulfilled" && <AdvisorWorkflowSelector workflowId={workflowId} revision={record.value.revision}
      workflows={workflows.value.map(({ definition }) => ({ id: definition.id, name: definition.name }))} />}
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
      <dt className="text-muted-foreground">Selected Workflow ID</dt><dd><code>{workflowId}</code></dd>
      {definition && <>
        <dt className="text-muted-foreground">Workflow</dt><dd>{definition.name}</dd>
        <dt className="text-muted-foreground">Execution policy</dt>
        <dd>{"effectivePolicy" in result && result.effectivePolicy === "read-only" ? "Read-only"
          : definition.executionPolicy === "standard" ? "Standard" : definition.executionPolicy === "read-only" ? "Read-only"
          : "No explicit policy verified"}</dd>
      </>}
      <dt className="text-muted-foreground">Status</dt><dd className="font-medium">{status}</dd>
    </dl>
    {result.message && <p className="text-sm text-muted-foreground">{result.message}</p>}
    {result.state === "missing" && <p className="text-sm text-muted-foreground">The selected Workflow is missing. Select an existing Workflow above, or create a Workflow and then select it here.</p>}
    {result.state === "unavailable" && !result.message && <p className="text-sm text-muted-foreground">ADT could not verify the Advisor configuration. Check repository access in Diagnostics and reload Settings.</p>}
    {"linkedAgents" in result && result.linkedAgents.length > 0 && <ul className="space-y-1 text-sm">
      {result.linkedAgents.map(({ id, agent, connection }) => <li key={id}>
        {agent ? <Link className="underline" href={`/workflows/agents/${id}`}>{agent.name}</Link> : <>Missing Agent <code>{id}</code></>}
        {agent && <> · {connection ? <Link className="underline" href="/workflows/connections">{connection.key}</Link> : <>Missing Connection <code>{agent.connectionKey}</code></>}
          {connection && !connection.enabled && connection.key !== codexRunnerConnection.key && " (disabled)"}</>}
      </li>)}
    </ul>}
    <div className="flex flex-wrap gap-2">
      {definition && <>
        <Link className={buttonStyles.secondary} href={workflowPath}>View Workflow</Link>
        <Link className={buttonStyles.secondary} href={`${workflowPath}/edit`}>Edit Workflow</Link>
      </>}
      {result.state === "missing" && <Link className={buttonStyles.primary} href="/workflows/definitions/new">Create a Workflow</Link>}
      {result.state === "invalid" && !definition && <Link className={buttonStyles.secondary} href="/workflows/definitions">Workflow definitions</Link>}
      <Link className={buttonStyles.subtle} href="/workflows/agents">Agents</Link>
      <Link className={buttonStyles.subtle} href="/workflows/connections">Connections</Link>
      {result.state === "unavailable" && <Link className={buttonStyles.secondary} href="/diagnostics" prefetch={false}>Diagnostics</Link>}
    </div>
  </div>;
}

export default async function SettingsPage() {
  const { access, session } = await requireRepositoryAccess("/settings");
  return <>
    <PageHeader title="Settings" description="Application configuration."
      action={<Link className={buttonStyles.secondary} href="/advisor">Back to Advisor</Link>} />
    <section id="advisor" aria-labelledby="advisor-settings-heading" className="adt-panel scroll-mt-20">
      <h2 id="advisor-settings-heading" className="text-lg font-semibold">Advisor configuration</h2>
      <p className="mt-1 text-sm text-muted-foreground">Choose the Workflow Advisor uses for new conversations. Previous conversations keep their original Workflow.</p>
      <Suspense fallback={<ContentLoading label="Loading Advisor configuration" rows={2} />}>
        <AdvisorConfiguration access={access} />
      </Suspense>
    </section>
    <KnowledgeSettings />
    <PermissionSettings actor={{ githubId: session.githubId, login: session.login }} />
  </>;
}
