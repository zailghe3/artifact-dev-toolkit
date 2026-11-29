import { gitReferenceSchema, type ConversationReference, type GitReference, type GitReferences, type ResolvedReference } from "../adt-runtime/src/conversation-reference-contract.ts";
import { agentDigest } from "./agent-journal.ts";
import { utf8Prefix, type AdmittedReference } from "./conversation-context.ts";
import type { ConversationStore } from "./conversation-store.ts";
import type { WritingBlockStore } from "./writing-blocks.ts";

export function historicalGitReferences(references: AdmittedReference[]): GitReference[] {
  return references.flatMap(({ reference, revision }) => {
    const git = gitReferenceSchema.safeParse(reference).data;
    return git ? [{ ...git, revision }] : [];
  });
}

export async function admitHistoricalReferences(references: AdmittedReference[], git: GitReference[], conversations: ConversationStore,
  writing: Pick<WritingBlockStore, "readRevision">) {
  if (agentDigest(historicalGitReferences(references)) !== agentDigest(git))
    throw new Error("conversation_historical_reference_unavailable");
  for (const { reference, revision, sourceTurnId } of references) {
    try {
      if (reference.kind === "conversation" || reference.kind === "turn" || reference.kind === "section")
        await conversations.requireHistoricalReference(reference, revision, sourceTurnId);
      else if (reference.kind === "writing") await writing.readRevision(reference.id, reference.revision);
    } catch (error) {
      if (error instanceof Error && ["conversation_reference_unavailable", "writing_block_not_found"].includes(error.message))
        throw new Error("conversation_historical_reference_unavailable");
      throw error;
    }
  }
  return references;
}

export async function admitReferences(input: ConversationReference[], git: GitReferences, conversations: ConversationStore,
  writing: Pick<WritingBlockStore, "readRevision">): Promise<ResolvedReference[]> {
  const remaining = [...git];
  const resolved = await Promise.all(input.map(async reference => {
    if (reference.kind === "conversation" || reference.kind === "turn" || reference.kind === "section")
      return conversations.reference(reference);
    if (reference.kind === "writing") {
      const row = await writing.readRevision(reference.id, reference.revision);
      if (reference.quote && !row.content.includes(reference.quote)) throw new Error("conversation_reference_unavailable");
      const text = reference.quote ?? utf8Prefix(row.content, 16_384);
      return { reference, revision: agentDigest([reference.id, row.revision]), label: row.title, text,
        shortened: !reference.quote && text !== row.content };
    }
    const index = remaining.findIndex(value => value.reference.kind === reference.kind && value.reference.id === reference.id &&
      value.reference.revision === reference.revision && (!reference.revision || value.revision === reference.revision));
    if (index < 0) throw new Error("conversation_reference_unavailable");
    return remaining.splice(index, 1)[0];
  }));
  if (remaining.length) throw new Error("conversation_reference_unavailable");
  return resolved;
}
