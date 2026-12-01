import { Suspense } from "react";
import Link from "next/link";
import { ADVISOR_WORKFLOW_ID } from "@/adt-runtime/src/conversation-contract";
import { ContentLoading } from "@/components/ContentLoading";
import { PageHeader, buttonStyles } from "@/components/Ui";
import { requireRepositoryAccess } from "@/lib/auth";
import { GitHubDefinitionFailure } from "@/lib/github-definition-response";
import type { RepositoryAccessContext } from "@/lib/repository-authorization";
import { validateAndComposeWorkflow, workflowAgentReferences } from "@/lib/workflow-definitions";
import { createWorkflowDefinitionRepository, listWorkflowConnectionIdentityDescriptors } from "@/lib/workflow-services";

const workflowPath = `/workflows/definitions/${ADVISOR_WORKFLOW_ID}`;

async function readAdvisorConfiguration(access: RepositoryAccessContext) {
  const repository = createWorkflowDefinitionRepository(access);
  let definition;
  let versions;
  try {
    versions = await repository.listWorkflows();
    definition = versions.find(value => value.definition.id === ADVISOR_WORKFLOW_ID)?.definition;
  } catch (error) {
    if (error instanceof GitHubDefinitionFailure && error.executionEvidence.upstreamStatus === undefined &&
      ["response_schema_invalid", "response_json_invalid"].includes(error.executionEvidence.cause)) {
      return { state: "invalid" as const, message: "A stored Workflow definition could not be read as a valid ADT Workflow." };
    }
    return { state: "unavailable" as const };
  }
  if (!definition) return { state: "missing" as const };

  let agentIds;
  try {
    agentIds = [...new Set(workflowAgentReferences(validateAndComposeWorkflow(definition, versions.map(value => value.definition))))];
  } catch {
    return { state: "invalid" as const, definition, message: "Review the Workflow graph and its reusable Workflow references." };
  }

  try {
    const [agents, connections] = await Promise.all([
      repository.listAgents(),
      listWorkflowConnectionIdentityDescriptors(access),
    ]);
    const linkedAgents = agentIds.map(id => {
      const agent = agents.find(value => value.definition.id === id)?.definition;
      const connection = connections.find(value => value.key === agent?.connectionKey);
      return { id, agent, connection };
    });
    const invalid = linkedAgents.some(({ agent, connection }) => !agent || !connection);
    return {
      state: invalid ? "invalid" as const : "available" as const,
      definition, linkedAgents,
      ...(invalid ? { message: "Configure the missing Agents or Connections before starting a new Advisor run." } : {}),
    };
  } catch {
    return { state: "unavailable" as const, definition };
  }
}

async function AdvisorConfiguration({ access }: { access: RepositoryAccessContext }) {
  const result = await readAdvisorConfiguration(access);
  const definition = result.definition;
  const status = {
    available: "Available",
    missing: "Configuration missing",
    invalid: "Invalid configuration",
    unavailable: "Repository data unavailable",
  }[result.state];

  return <div className="mt-4 space-y-4">
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
      <dt className="text-muted-foreground">Workflow ID</dt><dd><code>{ADVISOR_WORKFLOW_ID}</code></dd>
      {definition && <>
        <dt className="text-muted-foreground">Workflow</dt><dd>{definition.name}</dd>
        <dt className="text-muted-foreground">Execution policy</dt>
        <dd>{definition.executionPolicy === "read-only" ? "Read-only" : definition.executionPolicy === "standard" ? "Standard" : "Inherited from Agents and reusable Workflows"}</dd>
      </>}
      <dt className="text-muted-foreground">Status</dt><dd className="font-medium">{status}</dd>
    </dl>
    {result.message && <p className="text-sm text-muted-foreground">{result.message}</p>}
    {result.state === "missing" && <p className="text-sm text-muted-foreground">Create a Workflow with the ID <code>{ADVISOR_WORKFLOW_ID}</code>, select its Agents and configure their Connections. Choose the execution policy in the Workflow editor.</p>}
    {result.state === "unavailable" && <p className="text-sm text-muted-foreground">ADT could not verify the Advisor configuration. Check repository access in Diagnostics and reload Settings.</p>}
    {"linkedAgents" in result && result.linkedAgents.length > 0 && <ul className="space-y-1 text-sm">
      {result.linkedAgents.map(({ id, agent, connection }) => <li key={id}>
        {agent ? <Link className="underline" href={`/workflows/agents/${id}`}>{agent.name}</Link> : <>Missing Agent <code>{id}</code></>}
        {agent && <> · {connection ? <Link className="underline" href="/workflows/connections">{connection.key}</Link> : <>Missing Connection <code>{agent.connectionKey}</code></>}</>}
      </li>)}
    </ul>}
    <div className="flex flex-wrap gap-2">
      {definition && <>
        <Link className={buttonStyles.secondary} href={workflowPath}>View Workflow</Link>
        <Link className={buttonStyles.secondary} href={`${workflowPath}/edit`}>Edit Workflow</Link>
      </>}
      {result.state === "missing" && <Link className={buttonStyles.primary} href="/workflows/definitions/new?advisor=1">Create Advisor Workflow</Link>}
      {result.state === "invalid" && !definition && <Link className={buttonStyles.secondary} href="/workflows/definitions">Workflow definitions</Link>}
      <Link className={buttonStyles.subtle} href="/workflows/agents">Agents</Link>
      <Link className={buttonStyles.subtle} href="/workflows/connections">Connections</Link>
      {result.state === "unavailable" && <Link className={buttonStyles.secondary} href="/diagnostics" prefetch={false}>Diagnostics</Link>}
    </div>
  </div>;
}

export default async function SettingsPage() {
  const { access } = await requireRepositoryAccess("/settings");
  return <>
    <PageHeader title="Settings" description="Application configuration."
      action={<Link className={buttonStyles.secondary} href="/advisor">Back to Advisor</Link>} />
    <section id="advisor" aria-labelledby="advisor-settings-heading" className="adt-panel scroll-mt-20">
      <h2 id="advisor-settings-heading" className="text-lg font-semibold">Advisor configuration</h2>
      <p className="mt-1 text-sm text-muted-foreground">Advisor uses the designated repository Workflow for new and existing Advisor Conversations.</p>
      <Suspense fallback={<ContentLoading label="Loading Advisor configuration" rows={2} />}>
        <AdvisorConfiguration access={access} />
      </Suspense>
    </section>
  </>;
}
