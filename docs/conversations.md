# Using Conversations

Conversations are the primary interactive surface for running an Agent or Workflow. Each submitted turn is backed by a durable Run with frozen execution context and maximum authority, subject to current mandatory checks.

## Start and continue

- Open **Conversations**, choose an Agent or Workflow, and send a message.
- Reopen a Conversation from History. Search and organisation controls help find earlier messages, outputs, interactions, drafts, and waiting work.
- Each new message starts a fresh Run against the current authorised definition of the same target. Earlier Runs keep their frozen definitions/settings/resources.
- Only one turn is active at a time. Cancel or retry through the Run controls when the recorded state permits it; an eligible retry retains the existing Run snapshot.
- If a submission outcome is uncertain, use the provided retry/reconciliation action so ADT reuses the same submission identity instead of creating duplicate work.
- Conversation alternatives can branch from history, edit a prior user message, or regenerate eligible output without rewriting the source exchange.
- Only the creator can delete a Conversation once active execution ends. Retained Runs and branches remain available; archive Conversations without a recorded creator instead.
- Standalone Runs remain available through Workflow history and their Run links.

## Compose, reference, and attach

- Compose in Markdown using the formatting controls or raw Markdown view.
- Add authorised references to Agents, Workflows, Artifacts, knowledge, earlier Conversation content, or writing blocks when relevant. A reference supplies context only; it does not change the execution target or authority.
- Attach existing Files or upload/paste/drop new content when object storage is available.
- ADT shows the current attachment limits, supported media/provider compatibility, extraction coverage, and any required user acknowledgement in the composer.
- Documents may contribute bounded extracted text; supported images may be sent natively; eligible Codex execution can receive explicitly authorised originals.
- If automatic document coverage is incomplete, approve the shortened context or choose an explicit passage. The original file remains available separately.
- Workflow authors decide which Agent nodes can receive attachments. A direct Agent Conversation supplies admitted attachments to that Agent.
- Run details retain the admitted file versions/context provenance so retries, branches, and historical inspection do not silently switch to newer content.

For storage provisioning/recovery, see [Object storage operations](object-storage.md).

## Manage earlier context

- Follow-ups can include eligible committed outputs, displayed results, accepted human responses, explicit references, and bounded earlier history.
- Older material may be summarised or omitted when context is constrained; the Conversation indicates when that happened.
- **Include exact exchange** requests the supported content of a selected exchange rather than relying on its summary. ADT rejects the selection if it cannot safely fit the current execution contract.
- Failed/cancelled outputs are not silently treated as successful context.
- Quote controls let you select an exact passage from authorised response/interaction content for the next message.
- Execution settings can narrow or override supported per-Run options exposed by the target. They cannot add capabilities that the Agent/Workflow did not authorise.
- Historical Runs retain the settings/resources that were admitted for them.

## Review and interact with a Run

- Expand **Workflow/Agent activity** to inspect execution progress, routes, waits, delegated work, plan updates, retries, tool activity, and bounded failure evidence relevant to the Run.
- When a Workflow asks for a Decision, Input, Edit, or Approval, respond to that exact request. ADT records the response and resumes the same suspended Run.
- Human interactions do not grant tool, repository, or publication authority beyond the admitted execution.
- Displayed outputs can be copied or quoted independently from the final Run result where the Workflow authored them.
- Knowledge/Artifact/improvement proposal actions open separate review flows; generating a proposal is not publication.
- Generated deliverable files appear through the Files lifecycle with their execution provenance.

## Review work in progress and editable output

- Eligible response text may appear while execution is still progressing. Interrupted/reconnecting views reconcile against the same durable Run and committed output remains authoritative.
- Writing blocks are persistent editable deliverables associated with an originating output. Saving/restoring changes the writing draft, not the immutable source Run.
- AI writing revisions are proposals against a specific saved draft revision and require human acceptance while that base remains current.
- Notifications link back to durable Runs and review requests and preserve their resolved/read status.

Exact current message/file limits, model/media compatibility, extraction budgets, and UI layout details are intentionally owned by the application, validation code, and relevant operator references rather than this guide.
