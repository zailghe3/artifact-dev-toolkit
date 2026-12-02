# Using Conversations

## Start and continue

- Open **Conversations**, choose an Agent or a Workflow, and send a message. A Workflow's saved input template can prefill the first message.
- Reopen a conversation from History. Search titles, earlier messages, committed output, recorded responses, decisions, or draft text. Select a result to open the matching exchange.
- Use **Organise** to pin, archive, restore, or categorise a conversation. These preferences apply to your account in the current repository. Use History filters to find archived or waiting conversations.
- The creator can confirm deletion once the active Run finishes or is cancelled. Deletion removes the conversation from History and direct conversation navigation. Its Runs and existing branches remain available.
- Open **Conversation alternatives** on a completed exchange to branch, edit the user message, or regenerate a successful response. A branch inherits the history through the selected exchange. Editing and regeneration inherit the earlier history and start a new Run at the selected message.
- An edit or regeneration keeps the original admitted reference revisions and explicit exact exchanges. While editing, remove a selection or use **Add reference** or **Add exact exchange** to choose a replacement. ADT checks current access to retained sources. Older turns display a notice when their selections could not be recovered.
- Each message starts a new Run with the current authorised definition of the same target. The timeline marks definition changes and links to each frozen Run under **Workflows**.
- The composer becomes available when the active turn ends. Use the Run controls to cancel or retry eligible work. Retrying the latest failed turn keeps its original Run and input.
- If submission cannot be confirmed, use **Retry submission** to check the same message identity. ADT recovers an accepted Run or admits the still-pending message once.
- **Workflows → Runs** provides technical history, including standalone Runs opened through existing links.

## Format messages and attach files

- Use the formatting toolbar or switch to Markdown. The canonical message is Markdown. Use Control+Enter or Command+Enter to send. Paste plain text with your browser's plain-text paste shortcut.
- Pick or drop local files, paste a supported clipboard image, or browse Files. Local uploads become repository library entries. Confirm **Attach pasted text** to retain a paste that exceeds the message limit as a text file.
- Select up to eight files per turn and 50 MiB total. The default upload limit is 25 MiB per file. Native images have limits of 4 MiB per image and 12 MiB total per execution.
- JPG, PNG and WebP can be previewed and used as native inputs with supported OpenAI Responses and Anthropic Messages models, and with Ollama models that advertise vision through the configured private endpoint. Other providers and models that lack confirmed image support report an explicit limitation.
- PDF, DOCX, XLSX, PPTX, CSV, TSV, Markdown, JSON and common source-code formats can supply extracted text. Extraction is bounded and may be unavailable for encrypted, malformed, scanned or oversized documents. Downloadable originals are preserved.
- A single-Agent Conversation sends attachments to its selected provider. Workflow authors use **Additional context → Attached file context** to select the receiving Agents. The composer checks the target, configured provider and effective model. Runtime verifies Ollama vision during admission.
- The composer shows original file size, available extracted text and the amount included for the Agent. Extraction is capped at 128 KiB per file. Attached documents share 96 KiB of model input, including JSON text escaping. Small documents can fit in full and a single document can use the full shared budget. The total input for an Agent receiving documents, including its Workflow input, is capped at 256 KiB. Previously admitted ranges remain eligible for reuse in their original turn and branches.
- When the automatic selection omits text, select **Send with shortened document content** or open **Choose a passage**, highlight the text, and select **Use selected passage**. The original file, including the full pasted text, remains downloadable.
- Run details record the selected UTF-8 range, extraction revision and budget. Retries, edits and regeneration preserve the original selection unless the edit removes or replaces it. Files with preserved historical references remain available after replacement or archive. [Object storage operations](object-storage.md)

## Manage earlier context

- Follow-ups can include final answers, displayed results, and accepted human responses from successful or rejected Runs. Decision context keeps the selected option and human guidance. Form context keeps the issued fields and accepted typed values. Recent exchanges get priority. A rolling summary carries older material across turns and Runtime restarts.
- **Include exact exchange in next message** preserves the full supported exchange. The assembled context identifies deliberate exclusions such as unselected options, preset form defaults, and hidden input context. If the supported exchange exceeds the context budget, ADT rejects that exact selection and reports the limit.
- The timeline flags summaries, shortened excerpts, and exchanges that could not fit. Run details show the original request and exact assembled Workflow input.
- Failed and cancelled turns stay visible in the timeline. Their outputs are excluded from follow-up context.
- To ask about a passage, open the quote control on a response, interaction, or draft. In **Quote interaction passage**, choose a specific option, reviewed passage, field, or answer. Select the range to quote or use **Quote full passage** for short text. Offered decision options can be quoted from the original request.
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

- A visible response can appear before its Run completes. ADT marks interrupted text, clears superseded or expired drafts, and replaces provisional text with authoritative output. These updates appear while the conversation is open.
- For an editable deliverable, open the writing block, edit and save a revision, or restore an earlier revision. The generated original stays in revision history.
- Request an AI revision with instructions for the whole saved draft or a selected passage. Inspect the text comparison and accept it while the base revision is current.
- Use the notification bell to return to a Run or review request. The list indicates when a request has resolved and retains read state.
