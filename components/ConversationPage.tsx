import { fileSelection } from "../adt-runtime/src/file-contract.ts";
import { ADVISOR_WORKFLOW_ID, conversationIdSchema, conversationTargetSchema } from "../adt-runtime/src/conversation-contract.ts";
import { requireRepositoryAccess } from "@/lib/auth";
import { conversationHref, type ConversationView } from "@/lib/conversation-client";
import { ConversationWorkspace } from "./ConversationWorkspace";

export async function ConversationPage({ view, params }: { view: ConversationView; params: Record<string, string | string[] | undefined> }) {
  const id = conversationIdSchema.safeParse(params.conversation).data;
  const turnId = conversationIdSchema.safeParse(params.turn).data;
  const sectionId = typeof params.section === "string" && params.section.length <= 256 ? params.section : undefined;
  const focus = turnId ? { turnId, sectionId } : undefined;
  const target = view === "/advisor" ? { kind: "workflow" as const, id: ADVISOR_WORKFLOW_ID } : conversationTargetSchema.safeParse({
    kind: params.agent ? "agent" : "workflow", id: params.agent ?? params.workflow,
  }).data;
  const seedFile = fileSelection.safeParse({ id: params.file, versionId: params.version }).data;
  const { access } = await requireRepositoryAccess(conversationHref(view, id, view === "/advisor" ? undefined : target, focus));
  const draftScope = `${access.repositoryId}:${access.githubId}:${access.installationId}:${process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH ?? "main"}`;
  return <ConversationWorkspace view={view} id={id} preselected={target} draftScope={draftScope} focus={focus} seedFile={seedFile} />;
}
