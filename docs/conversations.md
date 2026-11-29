# Using Conversations

## Start and continue

- Open **Conversations**, choose an Agent or a Workflow, and send a message. A Workflow's saved input template can prefill the first message.
- Reopen a conversation from History. Search titles, earlier messages, committed output, recorded responses, decisions, or draft text. Select a result to open the matching exchange.
- Use **Organise** to pin, archive, restore, or categorise a conversation. These preferences apply to your account in the current repository. Use History filters to find archived or waiting conversations.
- The creator can confirm deletion once the active Run finishes or is cancelled. Deletion removes the conversation from History and direct conversation navigation. Its Runs and existing branches remain available.
- Open **Conversation alternatives** on a completed exchange to branch, edit the user message, or regenerate a successful response. A branch inherits the history through the selected exchange. Editing and regeneration inherit the earlier history and start a new Run at the selected message.
- Each message starts a new Run with the current authorised definition of the same target. The timeline marks definition changes and links to each frozen Run under **Workflows**.
- The composer becomes available when the active turn ends. Use the Run controls to cancel or retry eligible work. Retrying the latest failed turn keeps its original Run and input.
- If submission cannot be confirmed, use **Retry submission** to check the same message identity. ADT recovers an accepted Run or admits the still-pending message once.
- **Workflows → Runs** provides technical history, including standalone Runs opened through existing links.

## Manage earlier context

- Follow-ups can include final answers, displayed results, and accepted human responses from successful or rejected Runs. For decisions, context includes the selected option's ID, title, value and description, with human guidance attributed separately. Recent exchanges get priority. A rolling summary carries older material across turns and Runtime restarts.
- **Include exact exchange in next message** preserves the full supported exchange. The assembled context identifies deliberate exclusions such as unselected options and hidden input context. Offered options remain available in the decision record. If the supported exchange exceeds the context budget, ADT rejects that exact selection and reports the limit.
- The timeline flags summaries, shortened excerpts, and exchanges that could not fit. Run details show the original request and exact assembled Workflow input.
- Failed and cancelled turns stay visible in the timeline. Their outputs are excluded from follow-up context.
- To ask about a passage, open **Quote response passage** or the quote control on a recorded interaction or draft. Select text and add it to the composer.
- Use **Add reference** to find authorised Agents, Workflows, Artifacts, knowledge, conversations, turns, sections, or writing blocks. The reference supplies context. The execution target remains the one shown above the message.
- Use **Execution settings** to change supported options for the next run. Single-Agent Conversations expose compatible options. A Workflow exposes the settings its author permits on each node. Reset restores definition defaults. Earlier Runs retain their settings.
- ADT history supplies text at Workflow entry. Provider-side conversation continuation still requires explicit Workflow configuration.

## Review a response

- Switch between rendered and raw Markdown. For Runs with interactive Workflow blocks, **Copy all Workflow outputs** includes every section committed when the copy begins, in order. Other responses offer **Copy complete response**. Individual sections and code blocks also have their own copy controls.
- When a Workflow asks for a choice, answer, edit or approval, submit from the request in the turn. ADT resumes the same Run after recording the response. Reopen a recorded request to see its exact content and response.
- Open **Option content** before confirming a decision to review the value used by the next block. A static option without a value uses its title. Reopen a decision to inspect the selection, its human guidance and the original offered options.
- Use **Workflow activity** to see the blocks that ran, the selected routes and any waits or retries. Earlier pages remain available as the Run progresses. A pending sensitive tool approval has its own controls.
- **Display Output** sections appear during execution. For long sections, use **View full output** or copy the complete section.
- A **Knowledge Proposal** activation can offer **Review & save to knowledge** after the Run succeeds. Use **View output** to open its section. Repeated visits to the same block can offer separate actions, each tied to its source output. The editable draft records the source Run and revision.
- Review the draft, correct the evidence and metadata, and save it. Publication requires a separate review of the exact document and explicit confirmation. [Advisor and knowledge](advisor-setup.md)

## Review work in progress

- A visible response can appear before its Run completes. ADT replaces it when the authoritative output is ready. Interrupted text is marked in the timeline.
- For an editable deliverable, open the writing block, edit and save a revision, or restore an earlier revision. The generated original stays in revision history.
- Request an AI revision with instructions for the whole saved draft or a selected passage. Inspect the text comparison and accept it while the base revision is current.
- Use the notification bell to return to a Run or review request. The list indicates when a request has resolved and retains read state.
