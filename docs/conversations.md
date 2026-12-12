# Using Conversations

Conversations are the primary interactive surface for running an Agent or Workflow. Each submitted turn is backed by a durable Run with frozen execution context and maximum authority, subject to current mandatory checks.

## Start and continue

- Open **Conversations**, choose an Agent or Workflow, and send a message.
- Reopen a Conversation from History. Search and organisation controls help find earlier messages, outputs, interactions, drafts, and waiting work.
- Send a new message for a fresh Run using the current authorised definition of the same target. Only one turn can be active. Use the Run controls to cancel it.
- If sending was interrupted, choose **Retry submission**. ADT checks the original message identity and recovers an accepted Run or submits the pending message once.
- If the latest turn failed and retry is available, retry from the Run controls to keep the same Run, input and snapshots.
- Open **Conversation alternatives** to branch through a completed exchange, edit a message or regenerate a successful response. Editing and regeneration start new Runs from the preceding history. ADT rechecks access to retained references and attachments. Remove or replace selections while editing to change them.
- Only the creator can delete a Conversation once active execution ends. Retained Runs and branches remain available; archive Conversations without a recorded creator instead.
- Open **Workflows → Runs** for technical history, including standalone Runs.

## Compose, reference, and attach

- Use the formatting controls or edit Markdown directly. Choose **Add reference** to include authorised Agents, Workflows, Artifacts, knowledge, earlier exchanges or writing blocks as context. The target and permissions stay unchanged.
- Select from Files or upload, paste or drop content. Uploads become repository Files. Review the composer's limits, model compatibility and extraction coverage before sending.
- For incomplete coverage, select **Send with shortened document content** or **Choose a passage**, highlight text and select **Use selected passage**. Only that passage is authorised when selected. The original remains downloadable.
- Compatible models can receive native images. Grant original-file access explicitly for eligible Codex work. Run details show the admitted versions and passages.
- Direct execution targets the selected Agent. In a Workflow, enable **Additional context → Attached file context** for each intended Agent block.

For storage provisioning/recovery, see [Object storage operations](object-storage.md).

## Manage earlier context

- Follow-ups can include displayed results and accepted human responses from successful or rejected Runs. Failed and cancelled outputs stay out of automatic context. The timeline identifies summarised, shortened or omitted material.
- Use **Include exact exchange in next message** to retain a supported exchange in full. ADT rejects a selection that cannot fit. To ask about a single passage, quote it from the response, interaction or draft.
- Use **Execution settings** to adjust permitted options for the next Run. For a Workflow, the author chooses which settings each Agent block exposes. Use **Reset settings** to restore definition defaults.

## Review and interact with a Run

- Open **Workflow activity** to inspect routes, waits, retries and failures. See [Agent team review](agent-tools-and-recovery.md#review-agent-teams) for plans, delegation and tool approvals.
- Answer a Workflow request in the turn or Run details. For a decision, inspect **Option content** before confirming. Your recorded response resumes the same Run. Tool approvals have separate controls.
- Copy or quote an individual displayed section, or use **Copy all Workflow outputs** for the sections committed so far. Look in Files for registered deliverables.
- After a successful Run, **Review & save to knowledge** opens a [knowledge draft](advisor-setup.md#review-and-publish-knowledge) for that output. [Artifact and improvement proposals](advisor-improvements.md#review-and-implement) also require separate review and authorisation.

## Review work in progress and editable output

- Text shown during execution is provisional. After an interruption, reopen the Run to check its committed result.
- Edit, save or restore a writing block without changing the original Run output. Request an AI revision for the saved draft or a selected passage. Compare the proposal and accept it while the base revision is still current.
- Notifications link back to durable Runs and review requests and preserve their resolved/read status.
