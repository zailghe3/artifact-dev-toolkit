import type { ConversationReference, GitReferences, ResolvedReference } from "../adt-runtime/src/conversation-reference-contract.ts";
import { agentDigest } from "./agent-journal.ts";
import { utf8Prefix } from "./conversation-context.ts";
import type { ConversationStore } from "./conversation-store.ts";
import type { WritingBlockStore } from "./writing-blocks.ts";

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
